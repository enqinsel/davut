import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { WebSocketServer } from "ws";
import { phonePublicConfig, type PhoneServerConfig } from "./config";
import { PhoneManager, PhoneManagerError } from "./manager";
import { phoneSocketDirectory, phoneSocketPath } from "./socket-path";
import { twilioPath, validTwilioSignature } from "./signature";
import { PHONE_ID_PATTERN, validatePhoneAction } from "./validation";
import { RequestError } from "../server/http";
import { isRecord } from "../validation";
import { createRecordingLibrary, type RecordingServiceBoundary } from "./recording-library";

function respond(response: ServerResponse, status: number, value?: unknown) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  response.end(value === undefined ? undefined : JSON.stringify(value));
}

async function body(request: IncomingMessage, limit = 16_384): Promise<string> {
  if (Number(request.headers["content-length"] ?? 0) > limit) throw new RequestError(413, "TOO_LARGE", "İstek çok büyük.");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const raw of request) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    bytes += chunk.length;
    if (bytes > limit) throw new RequestError(413, "TOO_LARGE", "İstek çok büyük.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

type ManagerBoundary = Pick<PhoneManager, "getSnapshot" | "getDiagnostics" | "start" | "stop" | "archive" | "command" | "statusWebhook" | "hasSession" | "attachMedia" | "shutdown">;

export function createPhoneServers(config: PhoneServerConfig, manager: ManagerBoundary = new PhoneManager(config), options: { refreshAllowlist?: () => void; recordings?: RecordingServiceBoundary } = {}) {
  const view = () => {
    const session = manager.getSnapshot();
    // Read local policy on demand, without file I/O in active-call polling/audio.
    if (!session) options.refreshAllowlist?.();
    return { config: phonePublicConfig(config), session };
  };
  const control = createServer({ requestTimeout: 10_000, headersTimeout: 10_000, maxHeaderSize: 8192 }, async (request, response) => {
    try {
      // Numeric diagnostics stay on the private Unix listener, outside Next/ngrok.
      if (request.url === "/diagnostics" && request.method === "GET") { respond(response, 200, manager.getDiagnostics()); return; }
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname === "/recordings" || url.pathname === "/recordings/media") {
        if (!options.recordings) throw new RequestError(503, "RECORDING_UNAVAILABLE", "Ses kaydı hizmeti hazır değil.");
        if (url.pathname === "/recordings/media" && request.method === "GET") {
          const sessionId = url.searchParams.get("sessionId") ?? "";
          if (!PHONE_ID_PATTERN.test(sessionId) || [...url.searchParams.keys()].some((key) => !["sessionId", "channels", "download", "format"].includes(key) || url.searchParams.getAll(key).length !== 1) ||
            (url.searchParams.has("channels") && !["1", "2"].includes(url.searchParams.get("channels")!)) ||
            (url.searchParams.has("download") && url.searchParams.get("download") !== "1") ||
            (url.searchParams.has("format") && !["mp3", "wav"].includes(url.searchParams.get("format")!))) throw new RequestError(400, "INVALID_RECORDING_REQUEST", "Ses kaydı isteği geçersiz.");
          const format = (url.searchParams.get("format") ?? undefined) as "mp3" | "wav" | undefined;
          const result = await options.recordings.media(sessionId, url.searchParams.get("channels") === "2" ? 2 : 1, format);
          response.writeHead(200, { "Content-Type": result.contentType, "Content-Length": result.bytes.byteLength, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
          response.end(result.bytes);
          return;
        }
        if (url.pathname !== "/recordings" || url.search) { respond(response, 404); return; }
        if (request.method === "GET") { respond(response, 200, { recordings: options.recordings.list() }); return; }
        if (request.method !== "POST") { respond(response, 405); return; }
        if (request.headers["content-type"]?.split(";")[0] !== "application/json") throw new RequestError(415, "JSON_REQUIRED", "JSON isteği gerekiyor.");
        let action: unknown;
        try { action = JSON.parse(await body(request)); }
        catch (error) { if (error instanceof RequestError) throw error; throw new RequestError(400, "INVALID_JSON", "Ses kaydı isteği okunamadı."); }
        if (!isRecord(action) || !["refresh", "stop", "delete", "open-folder"].includes(String(action.action)) || typeof action.sessionId !== "string" || !PHONE_ID_PATTERN.test(action.sessionId) ||
          Object.keys(action).some((key) => !(action.action === "delete" ? ["action", "sessionId", "confirmed"] : ["action", "sessionId"]).includes(key)) ||
          (action.action === "delete" && action.confirmed !== true)) throw new RequestError(400, "INVALID_RECORDING_REQUEST", "Ses kaydı isteği veya silme onayı geçersiz.");
        if (action.action === "open-folder") {
          if (!options.recordings.openFolder) throw new RequestError(409, "RECORDING_NOT_LOCAL", "Bu kayıt için yerel klasör açılamıyor.");
          await options.recordings.openFolder(action.sessionId);
          const recording = options.recordings.get(action.sessionId);
          if (!recording) throw new RequestError(404, "RECORDING_NOT_FOUND", "Bu görüşmeye ait ses kaydı bulunamadı.");
          respond(response, 200, { recording });
          return;
        }
        const recording = action.action === "refresh" ? await options.recordings.refresh(action.sessionId)
          : action.action === "stop" ? await options.recordings.stop(action.sessionId)
          : await options.recordings.delete(action.sessionId);
        respond(response, 200, { recording });
        return;
      }
      if (request.url !== "/control") { respond(response, 404); return; }
      if (request.method === "GET") { respond(response, 200, view()); return; }
      if (request.method !== "POST") { respond(response, 405); return; }
      if (request.headers["content-type"]?.split(";")[0] !== "application/json") throw new RequestError(415, "JSON_REQUIRED", "JSON isteği gerekiyor.");
      let raw: unknown;
      try { raw = JSON.parse(await body(request)); }
      catch (error) { if (error instanceof RequestError) throw error; throw new RequestError(400, "INVALID_JSON", "Telefon isteği okunamadı."); }
      const action = validatePhoneAction(raw);
      if (action.action === "start") {
        // Revalidate even if the panel last saw a now-revoked permission.
        options.refreshAllowlist?.();
        await manager.start(action);
      }
      else if (action.action === "stop") await manager.stop(action.sessionId);
      else if (action.action === "archive") manager.archive(action.sessionId);
      else if (action.action === "command") await manager.command(action.sessionId, action.commandId, action.kind, action.content);
      respond(response, 200, view());
    } catch (error) {
      if (error instanceof RequestError || error instanceof PhoneManagerError) respond(response, error.status, { error: error.message, code: error.code });
      else respond(response, 500, { error: "Telefon işlemi tamamlanamadı.", code: "PHONE_ERROR" });
    }
  });
  const media = createServer({ requestTimeout: 10_000, headersTimeout: 10_000, maxHeaderSize: 8192 }, async (request, response) => {
    try {
      const statusId = twilioPath(request.url, "status");
      const recordingId = twilioPath(request.url, "recording");
      const id = statusId ?? recordingId;
      // Public listener has no management, configuration, archive or dialing route.
      if (!id || request.method !== "POST") { respond(response, 404); return; }
      if (request.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded") { respond(response, 415); return; }
      const form = new URLSearchParams(await body(request));
      const params: Record<string, string> = Object.create(null);
      for (const [key, value] of form) {
        if (Object.hasOwn(params, key)) { respond(response, 400); return; }
        params[key] = value;
      }
      if (!validTwilioSignature(config, request.headers["x-twilio-signature"], request.url!, params)) { respond(response, 403); return; }
      if (recordingId) {
        if (!options.recordings) { respond(response, 404); return; }
        await options.recordings.callback(recordingId, params);
      } else await manager.statusWebhook(id, params);
      respond(response, 204);
    } catch (error) {
      respond(response, error instanceof RequestError || error instanceof PhoneManagerError ? error.status : 400);
    }
  });
  const websocket = new WebSocketServer({ noServer: true, maxPayload: 65_536, perMessageDeflate: false });
  media.on("upgrade", (request, socket, head) => {
    const id = twilioPath(request.url, "media");
    if (request.method !== "GET" || !id || request.headers.origin || !manager.hasSession(id) || !validTwilioSignature(config, request.headers["x-twilio-signature"], request.url!, {}, true)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    websocket.handleUpgrade(request, socket, head, (ws) => {
      try { manager.attachMedia(id, ws); }
      catch { ws.close(1008, "Görüşme bağlantısı reddedildi."); }
    });
  });
  return { control, media, websocket, manager, recordings: options.recordings };
}

export async function preparePhoneSocket(projectRoot = process.cwd()): Promise<string> {
  const directory = phoneSocketDirectory(projectRoot);
  await mkdir(directory, { mode: 0o700, recursive: true });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) throw new Error("Telefon denetim dizininin izinleri güvenli değil.");
  const path = phoneSocketPath(projectRoot);
  try {
    const existing = await lstat(path);
    if (!existing.isSocket() || existing.uid !== process.getuid?.()) throw new Error("Telefon denetim yolunda beklenmeyen dosya var.");
    const active = await new Promise<boolean>((resolve) => {
      const socket = createConnection(path);
      socket.setTimeout(500);
      socket.once("connect", () => { socket.destroy(); resolve(true); });
      socket.once("timeout", () => { socket.destroy(); resolve(true); });
      socket.once("error", (error: NodeJS.ErrnoException) => { socket.destroy(); resolve(error.code !== "ECONNREFUSED" && error.code !== "ENOENT"); });
    });
    if (active) throw new Error("Telefon sunucusu zaten çalışıyor.");
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return path;
}

export async function startPhoneServers(config: PhoneServerConfig, options: { diagnostics?: boolean; refreshAllowlist?: () => void } = {}) {
  const path = await preparePhoneSocket();
  const recordings = await createRecordingLibrary(config);
  const servers = createPhoneServers(config, new PhoneManager(config, { diagnostics: options.diagnostics, recordings }), { ...options, recordings });
  try {
    await new Promise<void>((resolve, reject) => { servers.media.once("error", reject); servers.media.listen(8787, "127.0.0.1", () => { servers.media.off("error", reject); resolve(); }); });
    await new Promise<void>((resolve, reject) => { servers.control.once("error", reject); servers.control.listen(path, () => { servers.control.off("error", reject); resolve(); }); });
    await chmod(path, 0o600);
  } catch (error) { servers.media.close(); servers.control.close(); throw error; }
  return servers;
}
