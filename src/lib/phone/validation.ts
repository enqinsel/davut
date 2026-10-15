import { isRecord, normalizeTurkishPhone, validateSessionSettings } from "../validation";
import { validateOperatorCommandContent } from "../live/protocol";
import { RequestError } from "../server/http";
import { PHONE_LIMIT_MINUTES, type PhoneAction } from "./types";

export const PHONE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validatePhoneAction(value: unknown): PhoneAction {
  const invalid = (message = "Telefon isteği geçersiz."): never => { throw new RequestError(400, "INVALID_PHONE_REQUEST", message); };
  if (!isRecord(value)) return invalid();
  const allowed: Record<string, string[]> = {
    start: ["action", "name", "phone", "mission", "limitMinutes", "voice", "requestId", "confirmed", "recordAudio", "recordingConsent", "participantInformed"],
    stop: ["action", "sessionId"], archive: ["action", "sessionId"],
    command: ["action", "sessionId", "commandId", "kind", "content"],
  };
  if (typeof value.action !== "string" || !Object.hasOwn(allowed, value.action) || Object.keys(value).some((key) => !allowed[value.action as string].includes(key))) return invalid();
  if (value.action === "start") {
    if (value.confirmed !== true) return invalid("Gerçek arama için açık onay gerekiyor.");
    if ((value.recordAudio !== undefined && typeof value.recordAudio !== "boolean") || (value.recordingConsent !== undefined && typeof value.recordingConsent !== "boolean")) return invalid("Ses kaydı seçimi ve izin onayı geçersiz.");
    if (value.participantInformed !== undefined && typeof value.participantInformed !== "boolean") return invalid("Önceden bilgilendirme onayı geçersiz.");
    if (value.recordAudio === true && (value.recordingConsent !== true || value.participantInformed !== true)) return invalid("Yerel ses kaydı için yapay zekâ görüşmesi ve kayıt hakkında önceden bilgilendirme ve açık izin onaylarını doğrulayın.");
    if (typeof value.requestId !== "string" || !PHONE_ID_PATTERN.test(value.requestId)) return invalid();
    const settings = validateSessionSettings(value);
    if (!settings.ok) return invalid(Object.values(settings.errors)[0]);
    if (settings.value.limitMinutes !== PHONE_LIMIT_MINUTES) return invalid("İlk telefon testlerinde görüşme sınırı 2 dakikadır.");
    const phone = normalizeTurkishPhone(settings.value.phone ?? "");
    if (!/^\+905\d{9}$/.test(phone)) return invalid("Telefon testi için +90 ile başlayan 10 haneli bir cep telefonu numarası girin.");
    return { action: "start", ...settings.value, phone, requestId: value.requestId, confirmed: true,
      ...(value.recordAudio !== undefined ? { recordAudio: value.recordAudio } : {}),
      ...(value.recordingConsent !== undefined ? { recordingConsent: value.recordingConsent } : {}),
      ...(value.participantInformed !== undefined ? { participantInformed: value.participantInformed } : {}),
    };
  }
  if (typeof value.sessionId !== "string" || !PHONE_ID_PATTERN.test(value.sessionId)) return invalid();
  if (value.action === "command") {
    if (typeof value.commandId !== "string" || !PHONE_ID_PATTERN.test(value.commandId) || !["instructions", "commentary"].includes(value.kind as string) || typeof value.content !== "string") return invalid();
    const kind = value.kind as "instructions" | "commentary";
    const error = validateOperatorCommandContent(value.content.trim(), kind);
    if (error) return invalid(error);
    return { action: "command", sessionId: value.sessionId, commandId: value.commandId, kind, content: value.content.trim() };
  }
  return { action: value.action as "stop" | "archive", sessionId: value.sessionId };
}
