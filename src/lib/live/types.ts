export type SessionStatus = "idle" | "connecting" | "live" | "ending" | "ended" | "error";
export type CommandKind = "instructions" | "commentary";
export type CommandStatus = "pending" | "accepted" | "error" | "unconfirmed";
export type GreetingStatus = "not-started" | "waiting" | "sent" | "output-observed" | "failed";

/** Original fragments are retained: GPT-Live does not emit conversational turn IDs. */
export interface TranscriptFragment {
  id: string;
  speaker: "davut" | "interlocutor";
  text: string;
  startMs: number;
  endMs: number;
}

export interface OperatorCommand {
  id: string;
  kind: CommandKind;
  content: string;
  status: CommandStatus;
  message?: string;
  createdAt: number;
  source?: "operator" | "disclosure" | "system";
}

export interface AudioInputDevice {
  deviceId: string;
  label: string;
}

export interface LiveSessionState {
  /** Present only for server-managed phone calls; no local media is involved. */
  phone?: import("../phone/types").PhoneDetails;
  status: SessionStatus;
  message: string;
  error: string | null;
  sessionId: string | null;
  localSessionId: string | null;
  participantName: string;
  sessionType: "browser" | "phone";
  voice: LiveVoice;
  endReason: string | null;
  startedAt: number | null;
  endedAt: number | null;
  transcripts: TranscriptFragment[];
  commands: OperatorCommand[];
  usageSeconds: number | null;
  finalUsageConfirmed: boolean;
  micMuted: boolean;
  playbackBlocked: boolean;
  /** Negotiated playback path, not evidence that generated audio was heard. */
  audioOutputReady: boolean;
  greetingStatus: GreetingStatus;
  greetingError: string | null;
  limitMinutes: number;
  volume: number;
  audioInputs: AudioInputDevice[];
  devicesLoading: boolean;
  microphoneError: string | null;
  disclosureStatus: "not-sent" | CommandStatus;
}

export interface StartSessionOptions {
  name: string;
  mission: string;
  phone?: string;
  limitMinutes: number;
  deviceId?: string;
  voice?: LiveVoice;
  sessionType?: "browser" | "phone";
}

export interface AppendCommand {
  type: "session.instructions.append" | "session.commentary.append";
  event_id: string;
  delegation_id: string | null;
  content: string;
}

export interface CloseCommand {
  type: "session.close";
  event_id: string;
}

export type LiveCommand = AppendCommand | CloseCommand;

export interface TransportCallbacks {
  onEvent: (data: unknown) => void;
  onFailure: (message: string) => void;
  onPlaybackBlocked: (blocked: boolean) => void;
  onAudioOutputReady: (ready: boolean) => void;
  onMicrophoneEnded: () => void;
  onConnectionState: (state: "connected" | "disconnected") => void;
}

/** A later SIP sideband implements session events/commands without local media. */
export interface LiveTransport {
  connect(options: StartSessionOptions, signal: AbortSignal): Promise<{ sessionId: string }>;
  send(command: LiveCommand): void;
  releaseMedia(): void;
  close(): void;
  setMicrophoneMuted(muted: boolean): void;
  setVolume(volume: number): void;
  resumeAudio(): Promise<void>;
}

export type TransportFactory = (audio: HTMLAudioElement, callbacks: TransportCallbacks) => LiveTransport;
import type { LiveVoice } from "../validation";

