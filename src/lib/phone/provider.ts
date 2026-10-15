import twilio from "twilio";
import WebSocket from "ws";
import type { PhoneServerConfig } from "./config";

export interface CallResult { sid: string; status: string; duration?: string | null }
export interface CreateCallOptions {
  to: string; from: string; twiml: string; timeLimit: number; timeout: number;
  statusCallback: string; statusCallbackMethod: "POST"; statusCallbackEvent: string[];
}
export interface PhoneProvider {
  create(options: CreateCallOptions): Promise<CallResult>;
  end(sid: string, status: "completed" | "canceled"): Promise<CallResult>;
}
/** Narrow socket interface makes the paid transport replaceable in simulations. */
export interface PhoneSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  on(event: "open", listener: () => void): unknown;
  on(event: "message", listener: (data: unknown) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(event: "error", listener: (error: unknown) => void): unknown;
  send(data: string): unknown;
  close(code?: number, reason?: string): unknown;
  terminate(): unknown;
}
export function createPhoneProvider(config: PhoneServerConfig): PhoneProvider {
  // Never retry a billed create request. Twilio timeLimit remains effective if this process exits.
  // Missing credentials must not prevent the local setup/status server from starting.
  let client: ReturnType<typeof twilio> | null = null;
  const getClient = () => client ??= twilio(config.accountSid, config.authToken, { autoRetry: false, timeout: 12_000 });
  return {
    create: (options) => getClient().calls.create(options),
    end: (sid, status) => getClient().calls(sid).update({ status }),
  };
}
export function openLiveSocket(apiKey: string): PhoneSocket {
  return new WebSocket("wss://api.openai.com/v1/live/sessions", {
    headers: { Authorization: `Bearer ${apiKey}`, "User-Agent": "Davut-Control-Center/0.1 (Twilio-Voice)" },
    handshakeTimeout: 12_000, maxPayload: 1_048_576,
    perMessageDeflate: false, followRedirects: false,
  });
}
export function callTwiml(publicBaseUrl: string, sessionId: string): string {
  const response = new twilio.twiml.VoiceResponse();
  response.connect().stream({ url: `${publicBaseUrl.replace(/^https:/, "wss:")}/twilio/media/${sessionId}` });
  // A failed/disconnected bidirectional stream must not leave an answered call waiting.
  response.hangup();
  return response.toString();
}
