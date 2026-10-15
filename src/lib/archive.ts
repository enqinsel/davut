import type { LiveSessionState, TranscriptFragment } from "./live/types";
import { groupTranscriptTurns, transcriptTimestamp } from "./live/transcript-turns";
import type { PhoneDetails } from "./phone/types";
import type { PhoneRecording } from "./phone/recording-types";

export const ARCHIVE_STORAGE_KEY = "davut.conversation-archive.v1";
// Keep a conservative budget below common localStorage limits. Never evict records.
export const MAX_ARCHIVE_CHARACTERS = 2_000_000;
const ARCHIVE_VERSION = 1;

export interface ArchiveRecord {
  /** Optional extension keeps historical v1 browser records readable unchanged. */
  phone?: PhoneDetails;
  id: string;
  participantName: string;
  startedAt: number;
  endedAt: number;
  durationSeconds: number;
  sessionType: "browser" | "phone";
  voice: string;
  transcripts: TranscriptFragment[];
  usageSeconds: number | null;
  finalUsageConfirmed: boolean;
  pricePerMinuteUsd: number | null;
  estimatedCostUsd: number | null;
  outcome: "normal" | "error";
  endMessage: string;
  error: string | null;
}

export interface ArchiveTotals {
  conversationCount: number;
  /** Sum of reported API seconds, not wall-clock conversation duration. */
  usageSeconds: number | null;
  estimatedCostUsd: number | null;
  missingUsageCount: number;
  missingCostCount: number;
  /** Reported usage exists, but the final session.closed confirmation is absent. */
  unconfirmedUsageCount: number;
  twilioEstimatedCostUsd: number | null;
  missingTwilioCostCount: number;
  unconfirmedTwilioUsageCount: number;
}

/** Injected storage keeps the archive independent of React, media, and the server. */
export interface ArchiveStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type ArchiveErrorCode = "unavailable" | "corrupt" | "quota" | "write" | "verification" | "invalid" | "conflict";
export type ArchiveResult =
  | { ok: true; records: ArchiveRecord[] }
  | { ok: false; records: ArchiveRecord[]; error: string; code: ArchiveErrorCode };

const messages: Record<ArchiveErrorCode, string> = {
  unavailable: "Tarayıcının yerel depolama alanına erişilemiyor. Görüşme dökümünü .txt olarak dışa aktarın; tarayıcı izinlerini kontrol edip yeniden deneyin.",
  corrupt: "Yerel arşiv okunamadı veya desteklenmeyen bir biçimde. Mevcut verilerin üzerine yazılmadı. Yeni görüşmenin dökümünü dışa aktarabilirsiniz. Arşivi temizlemek mevcut kayıtları siler.",
  quota: "Yerel arşiv için depolama sınırına ulaşıldı. Hiçbir kayıt otomatik silinmedi. Görüşmeyi .txt olarak dışa aktarın; eski kayıtları sildikten sonra kaydetmeyi yeniden deneyin.",
  write: "Arşiv değişikliği kaydedilemedi. Canlı döküm korunuyor; .txt olarak dışa aktarabilir veya yeniden deneyebilirsiniz.",
  verification: "Arşiv değişikliğinin kalıcı olarak kaydedildiği doğrulanamadı. Canlı döküm korunuyor; .txt olarak dışa aktarabilir veya yeniden deneyebilirsiniz.",
  invalid: "Görüşme kaydı doğrulanamadığı için arşive yazılmadı. Canlı döküm korunuyor; .txt olarak dışa aktarabilirsiniz.",
  conflict: "Aynı görüşme kimliğiyle farklı bir kayıt bulundu veya arşiv başka bir sekmede değişti. Mevcut kaydın üzerine yazılmadı. Dökümü dışa aktarın ve arşivi yeniden yükleyin.",
};

function failure(code: ArchiveErrorCode, records: ArchiveRecord[] = []): ArchiveResult {
  return { ok: false, records, code, error: messages[code] };
}

function browserStorage(provided?: ArchiveStorage): ArchiveStorage | null {
  if (provided) return provided;
  try { return typeof window === "undefined" ? null : window.localStorage; }
  catch { return null; }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validDate(value: unknown): value is number {
  return nonnegative(value) && value <= 8_640_000_000_000_000;
}

function optionalNumber(value: unknown): value is number | null {
  return value === null || nonnegative(value);
}

/** Preserve each record's historical estimate; never reprice at today's rate. */
export function archiveCostEstimate(record: ArchiveRecord): number | null {
  return nonnegative(record.usageSeconds) && nonnegative(record.pricePerMinuteUsd) && nonnegative(record.estimatedCostUsd)
    ? record.estimatedCostUsd
    : null;
}

/** Twilio estimates stay separate from OpenAI; unknown rates never become zero. */
export function archiveTwilioCostEstimate(record: ArchiveRecord): number | null {
  const phone = record.sessionType === "phone" ? record.phone : undefined;
  return phone && nonnegative(phone.twilioDurationSeconds) && nonnegative(phone.twilioVoicePricePerMinuteUsd) &&
    nonnegative(phone.twilioMediaPricePerMinuteUsd) && nonnegative(phone.twilioEstimatedCostUsd)
    ? phone.twilioEstimatedCostUsd : null;
}

/** Only archived unique IDs count here. An active session is deliberately absent. */
export function archiveTotals(records: readonly ArchiveRecord[]): ArchiveTotals {
  const unique = new Map<string, ArchiveRecord>();
  for (const record of records) if (!unique.has(record.id)) unique.set(record.id, record);
  let usageSeconds = 0;
  let estimatedCostUsd = 0;
  let missingUsageCount = 0;
  let missingCostCount = 0;
  let unconfirmedUsageCount = 0;
  let phoneCount = 0;
  let twilioEstimatedCostUsd = 0;
  let missingTwilioCostCount = 0;
  let unconfirmedTwilioUsageCount = 0;
  for (const record of unique.values()) {
    if (nonnegative(record.usageSeconds)) {
      usageSeconds += record.usageSeconds;
      if (!record.finalUsageConfirmed) unconfirmedUsageCount++;
    } else missingUsageCount++;
    const estimate = archiveCostEstimate(record);
    if (estimate !== null) estimatedCostUsd += estimate;
    else missingCostCount++;
    if (record.sessionType === "phone") {
      phoneCount++;
      const twilioEstimate = archiveTwilioCostEstimate(record);
      if (twilioEstimate !== null) twilioEstimatedCostUsd += twilioEstimate;
      else missingTwilioCostCount++;
      if (record.phone && nonnegative(record.phone.twilioDurationSeconds) && !record.phone.twilioUsageConfirmed) unconfirmedTwilioUsageCount++;
    }
  }
  return {
    conversationCount: unique.size,
    usageSeconds: unique.size > 0 && missingUsageCount === unique.size ? null : usageSeconds,
    estimatedCostUsd: unique.size > 0 && missingCostCount === unique.size ? null : estimatedCostUsd,
    missingUsageCount, missingCostCount, unconfirmedUsageCount,
    twilioEstimatedCostUsd: phoneCount > 0 && missingTwilioCostCount === phoneCount ? null : twilioEstimatedCostUsd,
    missingTwilioCostCount, unconfirmedTwilioUsageCount,
  };
}

function label(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLength && !/[\u0000-\u001f\u007f]/.test(value);
}

function validFragment(value: unknown): value is TranscriptFragment {
  return isObject(value) && label(value.id, 200) && (value.speaker === "davut" || value.speaker === "interlocutor") &&
    typeof value.text === "string" && nonnegative(value.startMs) && nonnegative(value.endMs) && value.endMs >= value.startMs;
}

/** Only metadata is persisted; provider URLs, audio bytes and credentials are excluded. */
export function validArchiveRecording(value: unknown): value is PhoneRecording {
  return isObject(value) && label(value.sessionId, 200) && value.requested === true && value.consentConfirmed === true &&
    (value.callSid === null || (typeof value.callSid === "string" && /^CA[a-f0-9]{32}$/i.test(value.callSid))) &&
    (value.recordingSid === null || (typeof value.recordingSid === "string" && /^RE[a-f0-9]{32}$/i.test(value.recordingSid))) &&
    ["requested", "in-progress", "processing", "completed", "absent", "deleted", "error"].includes(String(value.status)) &&
    typeof value.stopped === "boolean" && (value.channels === null || value.channels === 1 || value.channels === 2) &&
    optionalNumber(value.durationSeconds) && optionalNumber(value.pricePerMinuteUsd) && optionalNumber(value.estimatedCostUsd) &&
    (value.error === null || (typeof value.error === "string" && value.error.length <= 2000)) &&
    validDate(value.createdAt) && validDate(value.updatedAt) && value.updatedAt >= value.createdAt &&
    (value.storage === undefined || value.storage === "twilio" || value.storage === "local") &&
    (value.storage !== "local" || (value.fileId === value.sessionId && typeof value.fileId === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.fileId) && value.recordingSid === null)) &&
    (value.fileId === undefined || (typeof value.fileId === "string" && value.fileId === value.sessionId)) &&
    (value.format === undefined || value.format === null || value.format === "mp3" || value.format === "wav") &&
    (value.partial === undefined || typeof value.partial === "boolean") &&
    (value.warning === undefined || value.warning === null || (typeof value.warning === "string" && value.warning.length <= 2000));
}

export function sameRecordingIdentity(previous: PhoneRecording, next: PhoneRecording): boolean {
  return previous.sessionId === next.sessionId &&
    (previous.storage ?? "twilio") === (next.storage ?? "twilio") &&
    (!previous.fileId || previous.fileId === next.fileId) &&
    (!previous.callSid || previous.callSid === next.callSid) &&
    (!previous.recordingSid || previous.recordingSid === next.recordingSid);
}

function normalizedRecording(value: PhoneRecording): PhoneRecording {
  return {
    sessionId: value.sessionId, requested: true, consentConfirmed: true, callSid: value.callSid,
    recordingSid: value.recordingSid, status: value.status, stopped: value.stopped, channels: value.channels,
    durationSeconds: value.durationSeconds, pricePerMinuteUsd: value.pricePerMinuteUsd,
    estimatedCostUsd: value.estimatedCostUsd, error: value.error, createdAt: value.createdAt, updatedAt: value.updatedAt,
    ...(value.storage !== undefined ? { storage: value.storage } : {}),
    ...(value.fileId !== undefined ? { fileId: value.fileId } : {}),
    ...(value.format !== undefined ? { format: value.format } : {}),
    ...(value.partial !== undefined ? { partial: value.partial } : {}),
    ...(value.warning !== undefined ? { warning: value.warning } : {}),
  };
}

function validPhone(value: unknown): value is PhoneDetails {
  return isObject(value) && ["dialing", "ringing", "connected", "speaking", "ending", "ended", "error"].includes(String(value.phase)) &&
    validDate(value.requestedAt) && (value.answeredAt === null || (validDate(value.answeredAt) && value.answeredAt >= value.requestedAt)) &&
    optionalNumber(value.twilioDurationSeconds) && typeof value.twilioUsageConfirmed === "boolean" &&
    optionalNumber(value.twilioVoicePricePerMinuteUsd) && optionalNumber(value.twilioMediaPricePerMinuteUsd) &&
    optionalNumber(value.twilioEstimatedCostUsd) && optionalNumber(value.openAiPricePerMinuteUsd) &&
    (value.recording === undefined || validArchiveRecording(value.recording));
}

function validRecord(value: unknown): value is ArchiveRecord {
  return isObject(value) && label(value.id, 200) && label(value.participantName, 80) &&
    validDate(value.startedAt) && validDate(value.endedAt) && value.endedAt >= value.startedAt &&
    nonnegative(value.durationSeconds) && (value.sessionType === "browser" || value.sessionType === "phone") &&
    label(value.voice, 64) && Array.isArray(value.transcripts) && value.transcripts.every(validFragment) &&
    optionalNumber(value.usageSeconds) && typeof value.finalUsageConfirmed === "boolean" &&
    optionalNumber(value.pricePerMinuteUsd) && optionalNumber(value.estimatedCostUsd) &&
    (value.outcome === "normal" || value.outcome === "error") && typeof value.endMessage === "string" &&
    (value.error === null || typeof value.error === "string") &&
    (value.phone === undefined || (value.sessionType === "phone" && validPhone(value.phone) &&
      (!value.phone.recording || value.phone.recording.sessionId === value.id)));
}

function chronological(transcripts: TranscriptFragment[]): TranscriptFragment[] {
  // Stable sort preserves delivery order for equal timestamps, including overlaps.
  return transcripts.map((entry) => ({ ...entry })).sort((left, right) => left.startMs - right.startMs);
}

function normalizedRecord(record: ArchiveRecord): ArchiveRecord {
  return {
    id: record.id, participantName: record.participantName, startedAt: record.startedAt,
    endedAt: record.endedAt, durationSeconds: record.durationSeconds, sessionType: record.sessionType,
    voice: record.voice, transcripts: chronological(record.transcripts), usageSeconds: record.usageSeconds,
    finalUsageConfirmed: record.finalUsageConfirmed, pricePerMinuteUsd: record.pricePerMinuteUsd,
    estimatedCostUsd: record.estimatedCostUsd, outcome: record.outcome, endMessage: record.endMessage,
    error: record.error,
    ...(record.phone ? { phone: normalizedPhone(record.phone) } : {}),
  };
}

function normalizedPhone(phone: PhoneDetails): PhoneDetails {
  return {
    phase: phone.phase, requestedAt: phone.requestedAt, answeredAt: phone.answeredAt,
    twilioDurationSeconds: phone.twilioDurationSeconds, twilioUsageConfirmed: phone.twilioUsageConfirmed,
    twilioVoicePricePerMinuteUsd: phone.twilioVoicePricePerMinuteUsd,
    twilioMediaPricePerMinuteUsd: phone.twilioMediaPricePerMinuteUsd,
    twilioEstimatedCostUsd: phone.twilioEstimatedCostUsd, openAiPricePerMinuteUsd: phone.openAiPricePerMinuteUsd,
    ...(phone.recording ? { recording: normalizedRecording(phone.recording) } : {}),
  };
}

function newestFirst(records: ArchiveRecord[]): ArchiveRecord[] {
  return records.toSorted((left, right) => right.startedAt - left.startedAt);
}

function decodeArchive(raw: string | null): ArchiveResult {
  if (raw === null) return { ok: true, records: [] };
  if (raw.length > MAX_ARCHIVE_CHARACTERS) return failure("corrupt");
  try {
    const data: unknown = JSON.parse(raw);
    if (!isObject(data) || data.version !== ARCHIVE_VERSION || !Array.isArray(data.records) || !data.records.every(validRecord)) return failure("corrupt");
    const ids = new Set(data.records.map((record) => record.id));
    if (ids.size !== data.records.length) return failure("corrupt");
    return { ok: true, records: newestFirst(data.records.map(normalizedRecord)) };
  } catch { return failure("corrupt"); }
}

export function readArchive(storage?: ArchiveStorage): ArchiveResult {
  const target = browserStorage(storage);
  if (!target) return failure("unavailable");
  try { return decodeArchive(target.getItem(ARCHIVE_STORAGE_KEY)); }
  catch { return failure("unavailable"); }
}

/** Returns null before a conversation starts or before its final drain completes. */
export function createArchiveRecord(state: LiveSessionState, pricePerMinuteUsd: number | null): ArchiveRecord | null {
  const startedAt = state.startedAt ?? (state.sessionType === "phone" ? state.phone?.requestedAt ?? null : null);
  if ((state.status !== "ended" && state.status !== "error") || !state.localSessionId || startedAt === null || state.endedAt === null) return null;
  const configuredRate = state.sessionType === "phone" ? state.phone?.openAiPricePerMinuteUsd : pricePerMinuteUsd;
  const rate = nonnegative(configuredRate) ? configuredRate : null;
  return {
    id: state.localSessionId, participantName: state.participantName,
    startedAt, endedAt: state.endedAt,
    // An unanswered phone attempt has a timestamp but no conversation duration.
    durationSeconds: state.sessionType === "phone" && state.phone?.answeredAt === null
      ? 0 : Math.max(0, (state.endedAt - startedAt) / 1000),
    sessionType: state.sessionType, voice: state.voice, transcripts: chronological(state.transcripts),
    usageSeconds: state.usageSeconds, finalUsageConfirmed: state.finalUsageConfirmed,
    pricePerMinuteUsd: rate,
    estimatedCostUsd: state.usageSeconds !== null && rate !== null ? (state.usageSeconds / 60) * rate : null,
    outcome: state.status === "error" ? "error" : "normal",
    endMessage: state.message, error: state.status === "error" ? state.error : null,
    ...(state.sessionType === "phone" && state.phone ? { phone: normalizedPhone(state.phone) } : {}),
  };
}

function writeArchive(target: ArchiveStorage, records: ArchiveRecord[], previousRaw: string | null, previousRecords: ArchiveRecord[]): ArchiveResult {
  const ordered = newestFirst(records);
  const serialized = JSON.stringify({ version: ARCHIVE_VERSION, records: ordered });
  if (serialized.length > MAX_ARCHIVE_CHARACTERS) return failure("quota", previousRecords);
  try {
    // This catches observable changes from another tab; localStorage itself is not transactional.
    if (target.getItem(ARCHIVE_STORAGE_KEY) !== previousRaw) return failure("conflict", previousRecords);
    target.setItem(ARCHIVE_STORAGE_KEY, serialized);
  } catch (error) {
    return failure(isObject(error) && error.name === "QuotaExceededError" ? "quota" : "write", previousRecords);
  }
  try {
    if (target.getItem(ARCHIVE_STORAGE_KEY) !== serialized) return failure("verification", previousRecords);
  } catch { return failure("verification", previousRecords); }
  return { ok: true, records: ordered };
}

export function saveArchiveRecord(record: ArchiveRecord, storage?: ArchiveStorage): ArchiveResult {
  if (!validRecord(record)) return failure("invalid");
  const target = browserStorage(storage);
  if (!target) return failure("unavailable");
  let raw: string | null;
  try { raw = target.getItem(ARCHIVE_STORAGE_KEY); }
  catch { return failure("unavailable"); }
  const existing = decodeArchive(raw);
  if (!existing.ok) return existing;
  const normalized = normalizedRecord(record);
  const duplicate = existing.records.find((entry) => entry.id === normalized.id);
  if (duplicate) {
    return JSON.stringify(duplicate) === JSON.stringify(normalized)
      ? existing
      : failure("conflict", existing.records);
  }
  return writeArchive(target, [normalized, ...existing.records], raw, existing.records);
}

/** Merge authenticated server metadata without replacing transcripts or legacy records. */
export function updateArchiveRecordings(recordings: readonly PhoneRecording[], storage?: ArchiveStorage): ArchiveResult {
  if (!recordings.every(validArchiveRecording)) return failure("invalid");
  const target = browserStorage(storage);
  if (!target) return failure("unavailable");
  let raw: string | null;
  try { raw = target.getItem(ARCHIVE_STORAGE_KEY); }
  catch { return failure("unavailable"); }
  const existing = decodeArchive(raw);
  if (!existing.ok) return existing;
  let changed = false;
  const records: ArchiveRecord[] = [];
  for (const entry of existing.records) {
    const previous = entry.phone?.recording;
    const next = previous && recordings.find((item) => item.sessionId === entry.id);
    if (!previous || !next || !entry.phone) { records.push(entry); continue; }
    if (!sameRecordingIdentity(previous, next)) return failure("conflict", existing.records);
    if (next.updatedAt < previous.updatedAt || (previous.status === "deleted" && next.status !== "deleted")) { records.push(entry); continue; }
    const normalized = normalizedRecording(next);
    if (JSON.stringify(previous) === JSON.stringify(normalized)) { records.push(entry); continue; }
    changed = true;
    records.push({ ...entry, phone: { ...entry.phone, recording: normalized } });
  }
  return changed ? writeArchive(target, records, raw, existing.records) : existing;
}

export function deleteArchiveRecord(id: string, storage?: ArchiveStorage): ArchiveResult {
  const target = browserStorage(storage);
  if (!target) return failure("unavailable");
  let raw: string | null;
  try { raw = target.getItem(ARCHIVE_STORAGE_KEY); }
  catch { return failure("unavailable"); }
  const existing = decodeArchive(raw);
  if (!existing.ok) return existing;
  if (!existing.records.some((record) => record.id === id)) return existing;
  return writeArchive(target, existing.records.filter((record) => record.id !== id), raw, existing.records);
}

/** The UI must obtain explicit confirmation; this also permits recovery from corrupt storage. */
export function clearArchive(storage?: ArchiveStorage): ArchiveResult {
  const target = browserStorage(storage);
  if (!target) return failure("unavailable");
  const existing = readArchive(target);
  try { target.removeItem(ARCHIVE_STORAGE_KEY); }
  catch { return failure("write", existing.records); }
  try {
    if (target.getItem(ARCHIVE_STORAGE_KEY) !== null) return failure("verification", existing.records);
  } catch { return failure("verification", existing.records); }
  return { ok: true, records: [] };
}

/** A plain-text export: never interpret transcript content as HTML or executable markup. */
export function transcriptToText(record: ArchiveRecord): string {
  const number = new Intl.NumberFormat("tr-TR", { maximumFractionDigits: 4 });
  const date = new Intl.DateTimeFormat("tr-TR", { dateStyle: "long", timeStyle: "medium", timeZone: "Europe/Istanbul" });
  const estimate = archiveCostEstimate(record);
  const twilioEstimate = archiveTwilioCostEstimate(record);
  const lines = [
    "DAVUT — GÖRÜŞME DÖKÜMÜ", "",
    `Görüşülen kişi: ${record.participantName}`,
    `Başlangıç: ${date.format(record.startedAt)} (Türkiye saati)`,
    `Bitiş: ${date.format(record.endedAt)} (Türkiye saati)`,
    `Süre: ${number.format(record.durationSeconds)} saniye`,
    `Görüşme türü: ${record.sessionType === "phone" ? "Telefon" : "Tarayıcı"}`,
    `Davut'un sesi: ${record.voice}`,
    `Sonuç: ${record.outcome === "error" ? "Hatayla sonlandı" : "Normal sonlandı"}`,
    `Son durum: ${record.endMessage}`,
    ...(record.error ? [`Hata: ${record.error}`] : []),
    `API kullanımı: ${record.usageSeconds === null ? "Bildirilmedi" : `${number.format(record.usageSeconds)} saniye (${record.finalUsageConfirmed ? "son kullanım doğrulandı" : "son kullanım doğrulanamadı"})`}`,
    `Tahmini OpenAI maliyeti: ${estimate === null ? "Hesaplanamadı" : `${number.format(estimate)} USD — kesin ücret değildir`}`,
    ...(record.pricePerMinuteUsd !== null ? [`OpenAI kayıtlı birim fiyatı: ${number.format(record.pricePerMinuteUsd)} USD/dakika`] : []),
    ...(record.sessionType === "phone" ? [
      `Twilio telefon süresi: ${record.phone?.twilioDurationSeconds == null ? "Bildirilmedi" : `${number.format(record.phone.twilioDurationSeconds)} saniye (${record.phone.twilioUsageConfirmed ? "son süre doğrulandı" : "son süre doğrulanamadı"})`}`,
      `Tahmini Twilio maliyeti: ${twilioEstimate === null ? "Hesaplanamadı; süre veya tarife eksik" : `${number.format(twilioEstimate)} USD — kesin ücret değildir`}`,
      ...(record.phone?.twilioVoicePricePerMinuteUsd != null ? [`Twilio kayıtlı arama tarifesi: ${number.format(record.phone.twilioVoicePricePerMinuteUsd)} USD/dakika`] : []),
      ...(record.phone?.twilioMediaPricePerMinuteUsd != null ? [`Twilio kayıtlı Media Streams tarifesi: ${number.format(record.phone.twilioMediaPricePerMinuteUsd)} USD/dakika`] : []),
      "Twilio tahmini arama ve Media Streams ücretleri içindir; vergiler, ek ücretler ve numara kirasını kapsamaz. Son sürenin doğrulanması, faturanın doğrulandığı anlamına gelmez.",
    ] : []),
    "", "Bu dosya yalnızca metin dökümüdür. Ses kaydı içermez.", "Zaman damgaları görüşme başlangıcına göredir.", "",
    ...groupTranscriptTurns(record.transcripts).flatMap((entry) => [`[${transcriptTimestamp(entry.startMs)}] ${entry.speaker === "davut" ? "Davut" : record.participantName}:`, entry.text, ""]),
  ];
  return lines.join("\n");
}

export function archiveFileName(record: ArchiveRecord): string {
  const name = record.participantName.normalize("NFC").replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "gorusme";
  const date = new Date(record.startedAt).toISOString().slice(0, 19).replace(/[T:]/g, "-");
  return `davut-${name}-${date}.txt`;
}
