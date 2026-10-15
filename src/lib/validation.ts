/** Shared, dependency-free validation. Never place secrets in this module. */
export const MAX_NAME_LENGTH = 80;
export const MAX_MISSION_LENGTH = 6000;
export const MIN_LIMIT_MINUTES = 1;
export const MAX_LIMIT_MINUTES = 60;
export const MAX_SDP_LENGTH = 50_000;
export const LIVE_VOICES = ["marin", "cedar", "meridian", "stone", "ripple"] as const;
export type LiveVoice = typeof LIVE_VOICES[number];
export const DEFAULT_VOICE: LiveVoice = "cedar";

export type SessionSettings = {
  name: string;
  mission: string;
  phone?: string;
  limitMinutes: number;
  voice: LiveVoice;
};

export type SettingsField = keyof SessionSettings;
export type SettingsErrors = Partial<Record<SettingsField, string>>;
export type SettingsValidation =
  | { ok: true; value: SessionSettings }
  | { ok: false; errors: SettingsErrors };

export function normalizeTurkishPhone(value: string): string {
  return value.trim().replace(/[\s()-]/g, "");
}

export function validatePhone(
  value: string,
  options: { required?: boolean } = {},
): string | null {
  if (!value.trim()) {
    return options.required ? "+90 ile başlayan bir telefon numarası girin." : null;
  }
  if (value.length > 40 || !/^\+90[1-9]\d{9}$/.test(normalizeTurkishPhone(value))) {
    return "+90 kodundan sonra 10 hane girin. Örnek: +90 532 123 45 67.";
  }
  return null;
}

export function validateSessionSettings(input: unknown): SettingsValidation {
  if (!isRecord(input)) {
    return { ok: false, errors: { mission: "Görüşme ayarları gereklidir." } };
  }
  const errors: SettingsErrors = {};
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const mission = typeof input.mission === "string" ? input.mission.trim() : "";

  if (!name || name.length > MAX_NAME_LENGTH || /[\r\n\u0000-\u001f]/.test(name)) {
    errors.name = `1–${MAX_NAME_LENGTH} karakter uzunluğunda bir ad girin.`;
  }
  if (!mission || mission.length > MAX_MISSION_LENGTH || mission.includes("\0")) {
    errors.mission = `1–${MAX_MISSION_LENGTH.toLocaleString("tr-TR")} karakter uzunluğunda bir görev girin.`;
  }

  let phone: string | undefined;
  if (input.phone !== undefined) {
    if (typeof input.phone !== "string") {
      errors.phone = "+90 ile başlayan bir telefon numarası girin. Tarayıcı testi için boş bırakabilirsiniz.";
    } else {
      const error = validatePhone(input.phone);
      if (error) errors.phone = error;
      else phone = normalizeTurkishPhone(input.phone) || undefined;
    }
  }
  const limitMinutes = input.limitMinutes;
  const voice = input.voice === undefined ? DEFAULT_VOICE : input.voice;
  if (!LIVE_VOICES.includes(voice as LiveVoice)) {
    errors.voice = "Davut için listede bulunan bir ses seçin.";
  }
  if (
    typeof limitMinutes !== "number" ||
    !Number.isInteger(limitMinutes) ||
    limitMinutes < MIN_LIMIT_MINUTES ||
    limitMinutes > MAX_LIMIT_MINUTES
  ) {
    errors.limitMinutes = `Süreyi ${MIN_LIMIT_MINUTES}–${MAX_LIMIT_MINUTES} dakika arasında tam sayı olarak girin.`;
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { name, mission, phone, limitMinutes: limitMinutes as number, voice: voice as LiveVoice } };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type SessionRequest = SessionSettings & { sdp: string };

export function validateSessionRequest(input: unknown):
  | { ok: true; value: SessionRequest }
  | { ok: false; error: string } {
  if (!isRecord(input)) return { ok: false, error: "Görüşme isteği JSON biçiminde olmalıdır." };
  const allowedKeys = new Set(["name", "mission", "phone", "limitMinutes", "voice", "sdp"]);
  if (Object.keys(input).some((key) => !allowedKeys.has(key))) {
    return { ok: false, error: "Görüşme isteği desteklenmeyen alanlar içeriyor." };
  }
  const settings = validateSessionSettings(input);
  if (!settings.ok) {
    return { ok: false, error: Object.values(settings.errors)[0] ?? "Görüşme ayarları geçersiz." };
  }
  // Require an actual WebRTC audio offer; never accept a caller-selected URL or transport.
  if (
    typeof input.sdp !== "string" ||
    input.sdp.length > MAX_SDP_LENGTH ||
    !/^v=0\r?\n/.test(input.sdp) ||
    !/^m=audio\s/m.test(input.sdp) ||
    input.sdp.includes("\0")
  ) {
    return { ok: false, error: "Geçerli bir WebRTC ses bağlantısı teklifi (SDP) gerekiyor. Tarayıcı testini yeniden başlatın." };
  }
  return { ok: true, value: { ...settings.value, sdp: input.sdp } };
}
