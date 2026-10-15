/** Metadata only. Missing storage identifies legacy Twilio recordings. */
export interface PhoneRecording {
  storage?: "local" | "twilio";
  fileId?: string;
  format?: "mp3" | "wav" | null;
  partial?: boolean;
  warning?: string | null;
  sessionId: string;
  requested: true;
  consentConfirmed: true;
  callSid: string | null;
  recordingSid: string | null;
  status: "requested" | "in-progress" | "processing" | "completed" | "absent" | "deleted" | "error";
  stopped: boolean;
  channels: number | null;
  durationSeconds: number | null;
  pricePerMinuteUsd: number | null;
  estimatedCostUsd: number | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}
