import { request as httpRequest } from "node:http";
import { lstat } from "node:fs/promises";
import { phoneSocketDirectory, phoneSocketPath } from "./socket-path";
import { phonePublicConfig, readPhoneConfig } from "./config";
import { assertLocalRequest, errorResponse, jsonResponse, readJsonBody, RequestError } from "../server/http";
import { validatePhoneAction } from "./validation";

export async function bridgeRequest(method: "GET" | "POST", body?: unknown): Promise<{ status: number; data: unknown }> {
  const directory = await lstat(phoneSocketDirectory());
  const socket = await lstat(phoneSocketPath());
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0 || !socket.isSocket() || socket.uid !== process.getuid?.() || (socket.mode & 0o077) !== 0) throw new Error("UNSAFE_LOCAL_SOCKET");
  return new Promise((resolve, reject) => {
    const serialized = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest({ socketPath: phoneSocketPath(), path: "/control", method, headers: { "Content-Type": "application/json", ...(serialized ? { "Content-Length": Buffer.byteLength(serialized) } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 4_000_000) { req.destroy(new Error("RESPONSE_TOO_LARGE")); return; }
        chunks.push(chunk);
      });
      res.on("error", reject);
      res.on("end", () => {
        try { resolve({ status: res.statusCode ?? 502, data: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
        catch { reject(new Error("INVALID_RESPONSE")); }
      });
    });
    req.setTimeout(25_000, () => req.destroy(new Error("BRIDGE_TIMEOUT")));
    req.on("error", reject);
    req.end(serialized);
  });
}

export async function phoneRoute(request: Request, dependencies: {
  environment?: Record<string, string | undefined>;
  bridge?: typeof bridgeRequest;
} = {}): Promise<Response> {
  try {
    assertLocalRequest(request, request.method !== "GET");
    const action = request.method === "POST" ? validatePhoneAction(await readJsonBody(request, 16_384)) : undefined;
    if (!["GET", "POST"].includes(request.method)) throw new RequestError(405, "METHOD_NOT_ALLOWED", "Bu işlem desteklenmiyor.");
    try {
      const result = await (dependencies.bridge ?? bridgeRequest)(request.method as "GET" | "POST", action);
      return jsonResponse(result.data, result.status);
    } catch {
      if (request.method === "GET") return jsonResponse({ config: phonePublicConfig(readPhoneConfig(dependencies.environment ?? process.env), false), session: null });
      // A timed-out POST may have created a call. Never retry it automatically.
      throw new RequestError(503, "PHONE_BRIDGE_UNAVAILABLE", "Telefon sunucusuna ulaşılamadı. npm run phone:server işlemini kontrol edin. Arama isteği gönderildiyse sonucu belirsiz olabilir; yeniden arama başlatmadan panelin bağlantısını ve Twilio arama durumunu kontrol edin.");
    }
  } catch (error) {
    if (error instanceof RequestError) return errorResponse(error);
    return errorResponse(new RequestError(500, "PHONE_ERROR", "Telefon işlemi tamamlanamadı."));
  }
}
