import type { CommandKind, LiveSessionState, TranscriptFragment } from "./types";
import { DEFAULT_VOICE } from "../validation";

// A UTF-8 byte is an upper bound on a byte-level BPE token. This conservative
// bound respects Live's 500-token append limit without shipping a tokenizer.
export const MAX_COMMAND_BYTES = 500;
export const DEFAULT_LIMIT_MINUTES = 10;

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function createInitialState(): LiveSessionState {
  return {
    status: "idle", message: "Tarayıcı testine hazır", error: null,
    sessionId: null, startedAt: null, endedAt: null, transcripts: [], commands: [],
    localSessionId: null, participantName: "", sessionType: "browser", voice: DEFAULT_VOICE, endReason: null,
    usageSeconds: null, finalUsageConfirmed: false, micMuted: false,
    playbackBlocked: false, audioOutputReady: false, greetingStatus: "not-started", greetingError: null,
    limitMinutes: DEFAULT_LIMIT_MINUTES, volume: 0.85,
    audioInputs: [], devicesLoading: false, microphoneError: null,
    disclosureStatus: "not-sent",
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Unknown events are valid and safely ignored; malformed JSON is not logged. */
export function parseLiveEvent(data: unknown): Record<string, unknown> | null {
  try {
    const parsed: unknown = typeof data === "string" ? JSON.parse(data) : data;
    return isRecord(parsed) && typeof parsed.type === "string" ? parsed : null;
  } catch {
    return null;
  }
}

export function transcriptFragment(event: Record<string, unknown>, fallbackId: string): TranscriptFragment | null {
  if (event.type !== "session.input_transcript.delta" && event.type !== "session.output_transcript.delta") return null;
  if (typeof event.delta !== "string" || typeof event.start_ms !== "number" || typeof event.end_ms !== "number") return null;
  if (!Number.isFinite(event.start_ms) || !Number.isFinite(event.end_ms) || event.start_ms < 0 || event.end_ms < event.start_ms) return null;
  return {
    id: typeof event.event_id === "string" ? event.event_id : fallbackId,
    speaker: event.type === "session.input_transcript.delta" ? "interlocutor" : "davut",
    text: event.delta, startMs: event.start_ms, endMs: event.end_ms,
  };
}

export function usageSeconds(event: Record<string, unknown>): number | null {
  const usage = event.usage;
  return isRecord(usage) && typeof usage.seconds === "number" && Number.isFinite(usage.seconds) && usage.seconds >= 0 ? usage.seconds : null;
}

export function acknowledgementKind(type: string): CommandKind | null {
  if (type === "session.instructions.appended") return "instructions";
  if (type === "session.commentary.appended") return "commentary";
  return null;
}

export function validateCommandContent(content: string): string | null {
  if (!content.trim()) return "Göndermeden önce bir talimat yazın.";
  if (utf8ByteLength(content) > MAX_COMMAND_BYTES) return `Talimat ${MAX_COMMAND_BYTES} UTF-8 baytını aşmamalıdır. Bu sınır, 500 token sınırının aşılmasını önler.`;
  return null;
}

// One startup trigger after session.started and the output path is ready. The name, mission and disclosure
// rules are already present in the server-created session instructions.
export const DISCLOSURE_INSTRUCTION = "Karşı tarafın konuşmasını beklemeden hemen tek bir doğal Türkçe açılış yap. Ayarlardaki kişi adı ve hitabıyla selamla. Davut adlı yapay zekâ asistanı olduğunu, konuşmanın canlı yazıya aktarıldığını ve dökümün bu tarayıcıda yerel arşivlendiğini kısaca belirt. Ses kaydı deme. Göreve uygun tek kısa giriş yap; sonra dur ve yanıtı dinle. Selamlamayı tekrarlama.";

const OPERATOR_INSTRUCTION_PREFIX = "Operatör görevi (konuşmacının sorusu değil): ";
const OPERATOR_INSTRUCTION_SUFFIX = "\nYanıt verme veya aynen okuma. Karşı tarafı kesmeden sıradaki doğal fırsatta uygula, sonra dinle.";

export function operatorCommandContent(content: string, kind: CommandKind): string {
  return kind === "instructions" ? `${OPERATOR_INSTRUCTION_PREFIX}${content.trim()}${OPERATOR_INSTRUCTION_SUFFIX}` : content.trim();
}

export function operatorCommandByteLength(content: string, kind: CommandKind): number {
  return utf8ByteLength(operatorCommandContent(content, kind));
}

export function validateOperatorCommandContent(content: string, kind: CommandKind): string | null {
  if (!content.trim()) return "Göndermeden önce bir talimat yazın.";
  if (operatorCommandByteLength(content, kind) > MAX_COMMAND_BYTES) {
    return "Yönlendirme çok uzun. Operatör açıklamasıyla birlikte 500 UTF-8 baytını aşmaması için metni kısaltın.";
  }
  return null;
}

export const UNAVAILABLE_BACKEND_RESULT = "Bu tarayıcı denemesinde harici araçlar, internet araştırması ve gerçek telefon araması bağlı değil. İstenen harici işlem yapılmadı; bu görüşmede yalnızca konuşarak yardımcı olabilirim.";

export function closedReasonMessage(reason: unknown): string {
  switch (reason) {
    case "expired": return "Hizmetin süre sınırına ulaşıldığı için görüşme sona erdi.";
    case "content": return "Hizmet, güvenlik kontrolünün ardından görüşmeyi sonlandırdı.";
    case "connection_lost": return "Bağlantı kesildi; hizmet görüşmenin sona erdiğini doğruladı.";
    case "remote_hangup": return "Karşı tarafın bağlantısı görüşmeyi sonlandırdı.";
    default: return "Görüşme sona erdi.";
  }
}
