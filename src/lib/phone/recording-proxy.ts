import { request as httpRequest } from "node:http";
import { lstat } from "node:fs/promises";
import { assertLocalRequest, errorResponse, jsonResponse, readJsonBody, RequestError } from "../server/http";
import { isRecord } from "../validation";
import { phoneSocketDirectory, phoneSocketPath } from "./socket-path";
import { PHONE_ID_PATTERN } from "./validation";
import type { PhoneRecording } from "./recording-types";

const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
const MAX_METADATA_BYTES = 2 * 1024 * 1024;
const BRIDGE_TIMEOUT_MS = 25_000;
type RecordingAction = { action: "refresh" | "stop" | "delete" | "open-folder"; sessionId: string; confirmed?: true };
interface BridgeResult { status: number; contentType: string; bytes: Buffer }
interface RecordingDependencies { bridge?: typeof recordingBridgeRequest }

/** Every request stays on the private, owner-only Unix socket. No caller-supplied URL or SID. */
export async function recordingBridgeRequest(method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal): Promise<BridgeResult> {
  if (!/^\/recordings(?:\/media\?sessionId=[0-9a-f-]{36}(?:&download=1)?(?:&channels=2)?(?:&format=(?:mp3|wav))?)?$/i.test(path)) throw new Error("INVALID_RECORDING_PATH");
  const directory = await lstat(phoneSocketDirectory());
  const socket = await lstat(phoneSocketPath());
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0 || !socket.isSocket() || socket.uid !== process.getuid?.() || (socket.mode & 0o077) !== 0) throw new Error("UNSAFE_LOCAL_SOCKET");
  if (signal?.aborted) throw new Error("REQUEST_ABORTED");
  return new Promise((resolve, reject) => {
    const serialized = body === undefined ? undefined : JSON.stringify(body);
    const maxBytes = path.startsWith("/recordings/media?") ? MAX_MEDIA_BYTES : MAX_METADATA_BYTES;
    let settled = false;
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); };
    const fail = (error: Error) => { if (!settled) { settled = true; cleanup(); reject(error); } };
    const req = httpRequest({
      socketPath: phoneSocketPath(), path, method,
      headers: { "Accept": path.startsWith("/recordings/media?") ? "audio/mpeg, audio/wav" : "application/json", ...(serialized ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(serialized) } : {}) },
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const declaredLength = Number(res.headers["content-length"] ?? "0");
      if (!Number.isSafeInteger(declaredLength) || declaredLength > maxBytes || declaredLength < 0) { req.destroy(new Error("RESPONSE_TOO_LARGE")); res.destroy(); return; }
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) { req.destroy(new Error("RESPONSE_TOO_LARGE")); res.destroy(); return; }
        chunks.push(chunk);
      });
      res.on("error", fail);
      res.on("aborted", () => fail(new Error("BRIDGE_RESPONSE_ABORTED")));
      res.on("end", () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ status: res.statusCode ?? 502, contentType: res.headers["content-type"] ?? "", bytes: Buffer.concat(chunks) });
      });
    });
    const abort = () => req.destroy(new Error("REQUEST_ABORTED"));
    const timer = setTimeout(() => req.destroy(new Error("BRIDGE_TIMEOUT")), BRIDGE_TIMEOUT_MS);
    req.on("error", fail);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    req.end(serialized);
  });
}

function assertRecordingRequest(request: Request): void {
  assertLocalRequest(request, request.method === "POST");
  const referrer = request.headers.get("referer");
  if (referrer !== null) {
    try {
      const actualOrigin = new URL(`${new URL(request.url).protocol}//${request.headers.get("host")}`).origin;
      if (new URL(referrer).origin !== actualOrigin) throw new Error("REFERRER_REJECTED");
    } catch {
      throw new RequestError(403, "ORIGIN_REJECTED", "Ses kaydını aynı localhost panelinden açın.");
    }
  }
}

function invalidRequest(): never { throw new RequestError(400, "INVALID_RECORDING_REQUEST", "Ses kaydı isteği geçersiz."); }
function validateAction(value: unknown): RecordingAction {
  if (!isRecord(value) || !["refresh", "stop", "delete", "open-folder"].includes(value.action as string) || typeof value.sessionId !== "string" || !PHONE_ID_PATTERN.test(value.sessionId)) return invalidRequest();
  const fields = value.action === "delete" ? ["action", "sessionId", "confirmed"] : ["action", "sessionId"];
  if (Object.keys(value).some((key) => !fields.includes(key)) || (value.action === "delete" && value.confirmed !== true)) return invalidRequest();
  return { action: value.action as RecordingAction["action"], sessionId: value.sessionId, ...(value.action === "delete" ? { confirmed: true as const } : {}) };
}

function providerError(status: number): RequestError {
  if (status === 404) return new RequestError(404, "RECORDING_NOT_FOUND", "Bu görüşmeye ait ses dosyası bulunamadı. Dosya taşınmış veya silinmiş olabilir.");
  if (status === 409) return new RequestError(409, "RECORDING_NOT_READY", "Ses kaydı veya istenen dosya biçimi bu işlem için hazır değil. Kayıt durumunu yenileyin.");
  if (status === 400) return new RequestError(400, "INVALID_RECORDING_REQUEST", "Ses kaydı isteği kabul edilmedi.");
  if (status === 403) return new RequestError(403, "RECORDING_FORBIDDEN", "Bu ses kaydına erişim reddedildi.");
  return new RequestError(status === 503 ? 503 : 502, "RECORDING_UNAVAILABLE", "Ses kaydı işlemi tamamlanamadı. Telefon sunucusunu ve kayıt durumunu kontrol edin; işlem otomatik tekrarlanmadı.");
}

function decodeMetadata(result: BridgeResult): unknown {
  if (result.status !== 200) throw providerError(result.status);
  if (result.bytes.length > MAX_METADATA_BYTES || result.contentType.split(";")[0].trim() !== "application/json") throw providerError(502);
  try { return JSON.parse(result.bytes.toString("utf8")); } catch { throw providerError(502); }
}

/** Select metadata explicitly. Never relay upstream error text, credentials, URLs or arbitrary headers. */
function publicRecording(value: unknown): PhoneRecording {
  const numberOrNull = (entry: unknown) => entry === null || (typeof entry === "number" && Number.isFinite(entry) && entry >= 0);
  if (!isRecord(value) || typeof value.sessionId !== "string" || !PHONE_ID_PATTERN.test(value.sessionId) || value.requested !== true || value.consentConfirmed !== true ||
    !(value.callSid === null || (typeof value.callSid === "string" && /^CA[0-9a-f]{32}$/i.test(value.callSid))) ||
    !(value.recordingSid === null || (typeof value.recordingSid === "string" && /^RE[0-9a-f]{32}$/i.test(value.recordingSid))) ||
    !["requested", "in-progress", "processing", "completed", "absent", "deleted", "error"].includes(value.status as string) || typeof value.stopped !== "boolean" ||
    ![null, 1, 2].includes(value.channels as number | null) || !numberOrNull(value.durationSeconds) || !numberOrNull(value.pricePerMinuteUsd) || !numberOrNull(value.estimatedCostUsd) ||
    typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt) || value.createdAt < 0 || typeof value.updatedAt !== "number" || !Number.isFinite(value.updatedAt) || value.updatedAt < 0 ||
    !(value.error === null || typeof value.error === "string") ||
    !(value.storage === undefined || value.storage === "local" || value.storage === "twilio") ||
    !(value.fileId === undefined || (typeof value.fileId === "string" && PHONE_ID_PATTERN.test(value.fileId))) ||
    !(value.format === undefined || value.format === null || value.format === "mp3" || value.format === "wav") ||
    !(value.partial === undefined || typeof value.partial === "boolean") ||
    !(value.warning === undefined || value.warning === null || typeof value.warning === "string")) throw providerError(502);
  if (value.storage === "local" && (!value.fileId || value.recordingSid !== null)) throw providerError(502);
  return {
    sessionId: value.sessionId, requested: true, consentConfirmed: true,
    callSid: value.callSid as string | null, recordingSid: value.recordingSid as string | null,
    status: value.status as PhoneRecording["status"], stopped: value.stopped,
    channels: value.channels as number | null, durationSeconds: value.durationSeconds as number | null,
    pricePerMinuteUsd: value.pricePerMinuteUsd as number | null, estimatedCostUsd: value.estimatedCostUsd as number | null,
    error: value.error === null ? null : "Ses kaydı işlemi tamamlanamadı. Kayıt durumunu yeniden kontrol edin.",
    createdAt: value.createdAt, updatedAt: value.updatedAt,
    ...(value.storage === undefined ? {} : { storage: value.storage as PhoneRecording["storage"] }),
    ...(value.fileId === undefined ? {} : { fileId: value.fileId as string }),
    ...(value.format === undefined ? {} : { format: value.format as PhoneRecording["format"] }),
    ...(value.partial === undefined ? {} : { partial: value.partial as boolean }),
    ...(value.warning === undefined ? {} : { warning: value.warning === null ? null : value.format === "wav"
      ? "MP3 oluşturulamadı. FFmpeg kurulumunu kontrol edin; WAV kaydı korunuyor."
      : "Kayıtta kesinti veya eksik ses olabilir. İlk dinlemede iki kanalı da kontrol edin." }),
  };
}

export async function recordingRoute(request: Request, dependencies: RecordingDependencies = {}): Promise<Response> {
  try {
    assertRecordingRequest(request);
    if (!["GET", "POST"].includes(request.method)) throw new RequestError(405, "METHOD_NOT_ALLOWED", "Bu işlem desteklenmiyor.");
    if (new URL(request.url).search) invalidRequest();
    const action = request.method === "POST" ? validateAction(await readJsonBody(request, 2_048)) : undefined;
    const result = decodeMetadata(await (dependencies.bridge ?? recordingBridgeRequest)(request.method as "GET" | "POST", "/recordings", action, request.signal));
    if (!isRecord(result)) throw providerError(502);
    if (action) {
      const recording = publicRecording(result.recording);
      if (recording.sessionId !== action.sessionId) throw providerError(502);
      if (action.action === "delete" && recording.status !== "deleted") throw providerError(409);
      return jsonResponse({ recording });
    }
    if (!Array.isArray(result.recordings) || result.recordings.length > 10_000) throw providerError(502);
    return jsonResponse({ recordings: result.recordings.map(publicRecording) });
  } catch (error) {
    return errorResponse(error instanceof RequestError ? error : providerError(503));
  }
}

function parseRange(header: string, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2]) || size === 0) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    return Number.isSafeInteger(suffix) && suffix > 0 ? { start: Math.max(0, size - suffix), end: size - 1 } : null;
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) return null;
  return { start, end: Math.min(end, size - 1) };
}

export async function recordingMediaRoute(request: Request, dependencies: RecordingDependencies = {}): Promise<Response> {
  try {
    assertRecordingRequest(request);
    if (!["GET", "HEAD"].includes(request.method)) throw new RequestError(405, "METHOD_NOT_ALLOWED", "Bu işlem desteklenmiyor.");
    const query = new URL(request.url).searchParams;
    if ([...query.keys()].some((key) => !["sessionId", "download", "channels", "format"].includes(key) || query.getAll(key).length !== 1)) invalidRequest();
    const sessionId = query.get("sessionId");
    if (!sessionId || !PHONE_ID_PATTERN.test(sessionId) || (query.has("download") && query.get("download") !== "1") || (query.has("channels") && query.get("channels") !== "2") ||
      (query.has("format") && !["mp3", "wav"].includes(query.get("format")!))) invalidRequest();
    const path = `/recordings/media?sessionId=${sessionId}${query.has("download") ? "&download=1" : ""}${query.has("channels") ? "&channels=2" : ""}${query.has("format") ? `&format=${query.get("format")}` : ""}`;
    const result = await (dependencies.bridge ?? recordingBridgeRequest)("GET", path, undefined, request.signal);
    if (result.status !== 200) throw providerError(result.status);
    const contentType = result.contentType.split(";")[0].trim().toLowerCase();
    if (!["audio/mpeg", "audio/wav"].includes(contentType) || result.bytes.length === 0 || result.bytes.length > MAX_MEDIA_BYTES) throw providerError(502);
    const format = contentType === "audio/wav" ? "wav" : "mp3";
    if (query.has("format") && query.get("format") !== format) throw providerError(409);
    const headers = new Headers({
      "Content-Type": contentType, "Cache-Control": "no-store, max-age=0", "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin", "Accept-Ranges": "bytes",
      "Content-Disposition": `${query.has("download") ? "attachment" : "inline"}; filename="davut-gorusme.${format}"`,
    });
    const size = result.bytes.length;
    const rangeHeader = request.method === "HEAD" ? null : request.headers.get("range");
    if (rangeHeader) {
      const range = parseRange(rangeHeader, size);
      if (!range) {
        headers.set("Content-Range", `bytes */${size}`);
        headers.set("Content-Length", "0");
        return new Response(null, { status: 416, headers });
      }
      headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
      headers.set("Content-Length", String(range.end - range.start + 1));
      return new Response(new Uint8Array(result.bytes.subarray(range.start, range.end + 1)), { status: 206, headers });
    }
    headers.set("Content-Length", String(size));
    return new Response(request.method === "HEAD" ? null : new Uint8Array(result.bytes), { headers });
  } catch (error) {
    const response = errorResponse(error instanceof RequestError ? error : providerError(503));
    return request.method === "HEAD" ? new Response(null, { status: response.status, headers: response.headers }) : response;
  }
}
