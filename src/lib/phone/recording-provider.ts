import twilio from "twilio";
import { RequestError } from "../server/http";
import type { PhoneServerConfig } from "./config";

export interface ProviderRecording {
  accountSid: string;
  callSid: string;
  sid: string;
  status: string;
  channels: number | null;
  duration: string | null;
}
export interface RecordingMedia { bytes: Uint8Array; contentType: "audio/mpeg" }
export interface RecordingProvider {
  fetch(recordingSid: string): Promise<ProviderRecording>;
  list(callSid: string): Promise<ProviderRecording[]>;
  stop(callSid: string, recordingSid: string | null): Promise<ProviderRecording>;
  remove(recordingSid: string): Promise<boolean>;
  media(recordingSid: string, channels: 1 | 2): Promise<RecordingMedia>;
  /** Independently authenticate the known call before accepting a missing recording. */
  verifyAbsent?(callSid: string, recordingSid: string): Promise<boolean>;
}
export const RECORDING_MEDIA_LIMIT = 8 * 1024 * 1024;
const validSid = (sid: string) => /^RE[0-9a-f]{32}$/i.test(sid);

export function isTwilioResourceNotFound(error: unknown): boolean {
  return !!error && typeof error === "object" && "status" in error && error.status === 404 && "code" in error && error.code === 20404;
}

/** A recording 404 alone can also be an account/configuration problem, so it is insufficient. */
export async function verifyRecordingAbsent(accountSid: string, callSid: string, recordingSid: string, reads: {
  call: () => Promise<{ sid: string; accountSid: string }>;
  recording: () => Promise<ProviderRecording>;
}): Promise<boolean> {
  if (!/^AC[0-9a-f]{32}$/i.test(accountSid) || !/^CA[0-9a-f]{32}$/i.test(callSid) || !validSid(recordingSid)) return false;
  const call = await reads.call();
  if (call.sid !== callSid || call.accountSid !== accountSid) return false;
  try {
    const recording = await reads.recording();
    return recording.sid === recordingSid && recording.accountSid === accountSid && recording.callSid === callSid && recording.status === "deleted";
  } catch (error) {
    if (isTwilioResourceNotFound(error)) return true;
    throw error;
  }
}

/** Fixed Twilio origin; authenticated media never goes through the browser. */
export async function fetchRecordingMedia(config: Pick<PhoneServerConfig, "accountSid" | "authToken">, recordingSid: string, channels: 1 | 2, fetcher: typeof fetch = fetch): Promise<RecordingMedia> {
  if (!/^AC[0-9a-f]{32}$/i.test(config.accountSid) || !validSid(recordingSid)) throw new RequestError(400, "INVALID_RECORDING", "Ses kaydı kimliği geçersiz.");
  const base = `https://api.twilio.com/2010-04-01/Accounts/${config.accountSid}/Recordings/${recordingSid}.mp3`;
  const authorization = `Basic ${Buffer.from(`${config.accountSid}:${config.authToken}`).toString("base64")}`;
  const signal = AbortSignal.timeout(15_000);
  const load = async (requestedChannels: 1 | 2): Promise<Response> => {
    let url = new URL(`${base}?RequestedChannels=${requestedChannels}`);
    for (let redirects = 0; redirects <= 2; redirects++) {
      const response = await fetcher(url, {
        method: "GET", redirect: "manual", cache: "no-store", signal,
        headers: { Accept: "audio/mpeg", ...(url.origin === "https://api.twilio.com" ? { Authorization: authorization } : {}) },
      });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!location || redirects === 2) throw new Error("Unsupported media redirect");
      const next = new URL(location, url);
      // Never forward Basic credentials to the CDN. Unknown/external storage is unsupported.
      if (next.protocol !== "https:" || next.username || next.password || next.port ||
          !(next.origin === "https://api.twilio.com" && next.pathname === new URL(base).pathname ||
            /^[a-z0-9-]+\.twiliocdn\.com$/i.test(next.hostname))) throw new Error("Unsupported media redirect");
      url = next;
    }
    throw new Error("Unsupported media redirect");
  };
  try {
    const response = await load(channels);
    if (response.status === 400 && channels === 2) {
      await response.body?.cancel();
      throw new RequestError(409, "RECORDING_DUAL_UNAVAILABLE", "Twilio bu kaydı iki kanallı olarak sağlayamadı. Tek kanallı dosya otomatik indirilmedi.");
    }
    if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error("Media unavailable"); }
    const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (!type || !["audio/mpeg", "audio/mp3", "application/octet-stream"].includes(type)) {
      await response.body.cancel(); throw new Error("Invalid media type");
    }
    const length = response.headers.get("content-length");
    if (length && (!/^\d+$/.test(length) || Number(length) > RECORDING_MEDIA_LIMIT)) {
      await response.body.cancel(); throw new Error("Media too large");
    }
    const reader = response.body.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > RECORDING_MEDIA_LIMIT) { await reader.cancel(); throw new Error("Media too large"); }
        parts.push(value);
      }
    } finally { reader.releaseLock(); }
    if (!total) throw new Error("Empty media");
    return { bytes: Buffer.concat(parts, total), contentType: "audio/mpeg" };
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(502, "RECORDING_MEDIA_FAILED", "Ses kaydı Twilio’dan alınamadı. Kayıt henüz hazırlanıyor olabilir; tekrar deneyin.");
  }
}

export function createRecordingProvider(config: PhoneServerConfig): RecordingProvider {
  let client: ReturnType<typeof twilio> | null = null;
  const getClient = () => client ??= twilio(config.accountSid, config.authToken, { autoRetry: false, timeout: 12_000 });
  return {
    fetch: (sid) => getClient().recordings(sid).fetch(),
    list: (callSid) => getClient().recordings.list({ callSid, limit: 2 }),
    stop: (callSid, sid) => getClient().calls(callSid).recordings(sid ?? "Twilio.CURRENT").update({ status: "stopped" }),
    remove: (sid) => getClient().recordings(sid).remove(),
    media: (sid, channels) => fetchRecordingMedia(config, sid, channels),
    verifyAbsent: (callSid, recordingSid) => verifyRecordingAbsent(config.accountSid, callSid, recordingSid, {
      call: () => getClient().calls(callSid).fetch(),
      recording: () => getClient().recordings(recordingSid).fetch(),
    }),
  };
}
