import type { LiveSessionState, CommandKind } from "../live/types";
import type { SessionSettings } from "../validation";

export const PHONE_LIMIT_MINUTES = 2;
export type PhonePhase = "dialing" | "ringing" | "connected" | "speaking" | "ending" | "ended" | "error";
export interface PhoneDetails {
  recording?: import("./recording-types").PhoneRecording;
  phase: PhonePhase;
  requestedAt: number;
  answeredAt: number | null;
  twilioDurationSeconds: number | null;
  twilioUsageConfirmed: boolean;
  twilioVoicePricePerMinuteUsd: number | null;
  twilioMediaPricePerMinuteUsd: number | null;
  twilioEstimatedCostUsd: number | null;
  openAiPricePerMinuteUsd: number | null;
}
export interface PhoneConfiguration {
  twilioRecordingPricePerMinuteUsd?: number | null;
  ready: boolean;
  bridgeAvailable: boolean;
  missing: string[];
  allowedNumbers: string[];
  fromNumber: string | null;
  limitMinutes: number;
  twilioVoicePricePerMinuteUsd: number | null;
  twilioMediaPricePerMinuteUsd: number | null;
  openAiPricePerMinuteUsd: number | null;
}
export interface PhoneStartRequest extends SessionSettings {
  participantInformed?: boolean;
  recordAudio?: boolean;
  recordingConsent?: boolean;
  phone: string;
  requestId: string;
  confirmed: true;
}
export type PhoneAction =
  | ({ action: "start" } & PhoneStartRequest)
  | { action: "stop" | "archive"; sessionId: string }
  | { action: "command"; sessionId: string; commandId: string; kind: CommandKind; content: string };
export interface PhoneView {
  config: PhoneConfiguration;
  session: LiveSessionState | null;
}
