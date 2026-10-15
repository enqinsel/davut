import twilio from "twilio";
import type { PhoneServerConfig } from "./config";
import { PHONE_ID_PATTERN } from "./validation";

export function twilioPath(path: string | undefined, kind: "media" | "status" | "recording"): string | null {
  if (!path) return null;
  const prefix = `/twilio/${kind}/`;
  if (!path.startsWith(prefix)) return null;
  const id = path.slice(prefix.length).replace(/\/$/, "");
  return PHONE_ID_PATTERN.test(id) && path === `${prefix}${id}${path.endsWith("/") ? "/" : ""}` ? id : null;
}

/** Validate against configured external authority, never ngrok/Forwarded/Host headers. */
export function validTwilioSignature(config: PhoneServerConfig, signature: unknown, path: string, params: Record<string, string>, websocket = false): boolean {
  // New-call readiness (e.g. a changed allowlist) must not suppress a valid late
  // recording callback or an existing call's termination notification.
  if (!config.publicBaseUrl || !/^[a-f0-9]{32}$/i.test(config.authToken) || typeof signature !== "string" || signature.length > 100) return false;
  const httpsUrl = `${config.publicBaseUrl}${path}`;
  // Upgrade is an HTTPS handshake for the configured WSS URL. Both representations
  // bind the identical public authority/path with Twilio's official HMAC validator.
  // Twilio documents a trailing-slash variant for Voice WSS handshakes.
  const urls = websocket
    ? [httpsUrl, httpsUrl.replace(/^https:/, "wss:"), `${httpsUrl.replace(/\/$/, "")}/`, `${httpsUrl.replace(/^https:/, "wss:").replace(/\/$/, "")}/`]
    : [httpsUrl];
  try { return urls.some((url) => twilio.validateRequest(config.authToken, signature, url, params)); }
  catch { return false; }
}
