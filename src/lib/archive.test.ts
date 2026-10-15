import assert from "node:assert/strict";
import test from "node:test";
import {
  ARCHIVE_STORAGE_KEY, MAX_ARCHIVE_CHARACTERS, archiveFileName, archiveCostEstimate, archiveTwilioCostEstimate, archiveTotals, clearArchive,
  createArchiveRecord, deleteArchiveRecord, readArchive, saveArchiveRecord, transcriptToText, updateArchiveRecordings,
  type ArchiveRecord, type ArchiveStorage,
} from "./archive";
import type { PhoneRecording } from "./phone/recording-types";
import type { PhoneDetails } from "./phone/types";
import { createInitialState } from "./live/protocol";

class MemoryStorage implements ArchiveStorage {
  values = new Map<string, string>();
  writes = 0;
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.writes++; this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
}

function record(overrides: Partial<ArchiveRecord> = {}): ArchiveRecord {
  return {
    id: "local-session-1", participantName: "Ayça ablam", startedAt: Date.UTC(2026, 9, 13, 12, 32),
    endedAt: Date.UTC(2026, 9, 13, 12, 33), durationSeconds: 60, sessionType: "browser", voice: "marin",
    transcripts: [
      { id: "evt-two", speaker: "interlocutor", text: "Merhaba, hoş geldin.", startMs: 1500, endMs: 2500 },
      { id: "evt-one", speaker: "davut", text: "Selam Ayça ablam!", startMs: 0, endMs: 1000 },
    ],
    usageSeconds: 59.5, finalUsageConfirmed: true, pricePerMinuteUsd: 0.05,
    estimatedCostUsd: (59.5 / 60) * 0.05, outcome: "normal", endMessage: "Görüşme sona erdi.", error: null,
    ...overrides,
  };
}

function phoneDetails(overrides: Partial<PhoneDetails> = {}): PhoneDetails {
  return {
    phase: "ended", requestedAt: 60_000, answeredAt: 65_000, twilioDurationSeconds: 60,
    twilioUsageConfirmed: true, twilioVoicePricePerMinuteUsd: 0.4,
    twilioMediaPricePerMinuteUsd: 0.01, twilioEstimatedCostUsd: 0.41, openAiPricePerMinuteUsd: 0.05,
    ...overrides,
  };
}

test("archive persists separate chronological sessions, preserves Turkish and survives reload", () => {
  const storage = new MemoryStorage();
  const first = record();
  const second = record({ id: "local-session-2", participantName: "Engin", startedAt: first.startedAt + 120_000, endedAt: first.endedAt + 120_000 });
  assert.equal(saveArchiveRecord(first, storage).ok, true);
  assert.equal(saveArchiveRecord(second, storage).ok, true);
  const loaded = readArchive(storage);
  assert.equal(loaded.ok, true);
  assert.deepEqual(loaded.records.map((entry) => entry.id), [second.id, first.id]);
  assert.equal(loaded.records[1].participantName, "Ayça ablam");
  assert.deepEqual(loaded.records[1].transcripts.map((entry) => entry.id), ["evt-one", "evt-two"]);
  assert.equal(loaded.records[1].usageSeconds, 59.5);
  assert.equal(JSON.parse(storage.getItem(ARCHIVE_STORAGE_KEY)!).version, 1);
  assert.deepEqual(first.transcripts.map((entry) => entry.id), ["evt-two", "evt-one"], "source state must not be mutated");
});

test("same session is idempotent while conflicting data never overwrites stored transcript", () => {
  const storage = new MemoryStorage();
  assert.equal(saveArchiveRecord(record(), storage).ok, true);
  const original = storage.getItem(ARCHIVE_STORAGE_KEY);
  assert.equal(saveArchiveRecord(record(), storage).ok, true);
  assert.equal(storage.writes, 1);
  assert.equal(readArchive(storage).records.length, 1);
  const conflicting = saveArchiveRecord(record({ transcripts: [] }), storage);
  assert.equal(conflicting.ok, false);
  if (!conflicting.ok) assert.equal(conflicting.code, "conflict");
  assert.equal(storage.getItem(ARCHIVE_STORAGE_KEY), original);
});

test("corrupt, future-version and duplicate-ID archives are never silently replaced", () => {
  for (const raw of ["{invalid-json", JSON.stringify({ version: 2, records: [] }), JSON.stringify({ version: 1, records: [record(), record()] }), JSON.stringify({ version: 1, records: [{ ...record(), usageSeconds: "paid" }] })]) {
    const storage = new MemoryStorage();
    storage.setItem(ARCHIVE_STORAGE_KEY, raw);
    assert.equal(readArchive(storage).ok, false);
    const result = saveArchiveRecord(record({ id: "new" }), storage);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, "corrupt");
    assert.equal(deleteArchiveRecord("local-session-1", storage).ok, false);
    assert.equal(storage.getItem(ARCHIVE_STORAGE_KEY), raw);
  }
});

test("denied storage is a Turkish recoverable error without exposing browser error details", () => {
  const storage: ArchiveStorage = {
    getItem() { throw new Error("private browser failure details"); },
    setItem() { throw new Error("must not write"); },
    removeItem() { throw new Error("private browser failure details"); },
  };
  const result = saveArchiveRecord(record(), storage);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, "unavailable");
    assert.match(result.error, /dışa aktar/);
    assert.doesNotMatch(result.error, /private browser/);
  }
  assert.equal(clearArchive(storage).ok, false);
});

test("quota and general write failures keep the previous archive and pending transcript", () => {
  for (const name of ["QuotaExceededError", "SecurityError"]) {
    const storage = new MemoryStorage();
    const pending = record({ id: "new" });
    saveArchiveRecord(record(), storage);
    const old = storage.getItem(ARCHIVE_STORAGE_KEY);
    storage.setItem = () => { const error = new Error("storage failed"); error.name = name; throw error; };
    const result = saveArchiveRecord(pending, storage);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, name === "QuotaExceededError" ? "quota" : "write");
    assert.equal(storage.getItem(ARCHIVE_STORAGE_KEY), old);
    assert.equal(result.records.length, 1);
    assert.equal(pending.transcripts.length, 2);
    assert.match(transcriptToText(pending), /Merhaba, hoş geldin/);
  }
});

test("archive size ceiling never evicts older records or attempts an oversized write", () => {
  const storage = new MemoryStorage();
  saveArchiveRecord(record(), storage);
  const original = storage.getItem(ARCHIVE_STORAGE_KEY);
  const result = saveArchiveRecord(record({ id: "too-large", transcripts: [{ id: "large", speaker: "davut", startMs: 0, endMs: 1, text: "ğ".repeat(MAX_ARCHIVE_CHARACTERS) }] }), storage);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "quota");
  assert.equal(storage.getItem(ARCHIVE_STORAGE_KEY), original);
  assert.equal(storage.writes, 1);
});

test("save only reports success after exact readback, allowing a safe retry", () => {
  const storage = new MemoryStorage();
  storage.setItem = () => { /* Simulate a storage implementation silently dropping writes. */ };
  const result = saveArchiveRecord(record(), storage);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "verification");
  const retryStorage = new MemoryStorage();
  assert.equal(saveArchiveRecord(record(), retryStorage).ok, true);
  const originalGet = retryStorage.getItem.bind(retryStorage);
  let reads = 0;
  retryStorage.getItem = (key) => { reads++; if (reads === 3) throw new Error("readback unavailable"); return originalGet(key); };
  const uncertain = saveArchiveRecord(record({ id: "second" }), retryStorage);
  assert.equal(uncertain.ok, false);
  if (!uncertain.ok) assert.equal(uncertain.code, "verification");
  retryStorage.getItem = originalGet;
  assert.equal(saveArchiveRecord(record({ id: "second" }), retryStorage).ok, true);
  assert.equal(readArchive(retryStorage).records.length, 2, "retry recognizes an already persisted record");
});

test("an observed concurrent write is not overwritten with a stale archive snapshot", () => {
  const storage = new MemoryStorage();
  saveArchiveRecord(record(), storage);
  const originalGet = storage.getItem.bind(storage);
  let reads = 0;
  const concurrent = JSON.stringify({ version: 1, records: [record(), record({ id: "other-tab" })] });
  storage.getItem = (key) => { reads++; if (reads === 2) storage.values.set(key, concurrent); return originalGet(key); };
  const result = saveArchiveRecord(record({ id: "this-tab" }), storage);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "conflict");
  assert.equal(originalGet(ARCHIVE_STORAGE_KEY), concurrent);
});

test("single deletion and explicit clearing persist and verify the result", () => {
  const storage = new MemoryStorage();
  saveArchiveRecord(record(), storage);
  saveArchiveRecord(record({ id: "second" }), storage);
  assert.equal(deleteArchiveRecord("local-session-1", storage).ok, true);
  assert.deepEqual(readArchive(storage).records.map((entry) => entry.id), ["second"]);
  assert.equal(clearArchive(storage).ok, true);
  assert.equal(storage.getItem(ARCHIVE_STORAGE_KEY), null);
  storage.setItem(ARCHIVE_STORAGE_KEY, "corrupt-but-only-delete-with-explicit-user-confirmation");
  assert.equal(clearArchive(storage).ok, true);
  assert.equal(storage.getItem(ARCHIVE_STORAGE_KEY), null);
});

test("unsuccessful deletion and clear do not claim success", () => {
  const storage = new MemoryStorage();
  saveArchiveRecord(record(), storage);
  storage.setItem = () => { throw new Error("write failed"); };
  assert.equal(deleteArchiveRecord("local-session-1", storage).ok, false);
  assert.equal(readArchive(storage).records.length, 1);
  storage.removeItem = () => {};
  const result = clearArchive(storage);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "verification");
  assert.equal(result.records.length, 1);
});

test("only finalized started sessions produce archive records, using stable local ID and API-based estimated cost", () => {
  const initial = createInitialState();
  assert.equal(createArchiveRecord(initial, 0.05), null);
  assert.equal(createArchiveRecord({ ...initial, status: "error", endedAt: 120_000 }, 0.05), null);
  const state = {
    ...initial, status: "ended" as const, localSessionId: "stable-id", participantName: "Engin", startedAt: 60_000,
    endedAt: 120_000, usageSeconds: 42, finalUsageConfirmed: true, transcripts: record().transcripts,
    endReason: "client_requested", message: "Normal tamamlandı.", error: "Önceki talimat reddedildi.",
  };
  const archive = createArchiveRecord(state, 0.05)!;
  assert.equal(archive.id, "stable-id");
  assert.equal(archive.durationSeconds, 60);
  assert.equal(archive.estimatedCostUsd, (42 / 60) * 0.05);
  assert.equal(archive.outcome, "normal", "nonfatal operator errors do not mark a normal end as failed");
  assert.equal(archive.error, null);
  assert.equal(archive.endMessage, "Normal tamamlandı.");
  assert.equal(createArchiveRecord({ ...state, status: "ending" }, 0.05), null);
  const failed = createArchiveRecord({ ...state, status: "error", error: "Mikrofon bağlantısı kesildi." }, null)!;
  assert.equal(failed.outcome, "error");
  assert.equal(failed.estimatedCostUsd, null);
  assert.equal(failed.error, "Mikrofon bağlantısı kesildi.");
  const missingUsage = createArchiveRecord({ ...state, usageSeconds: null, finalUsageConfirmed: false }, 0.05)!;
  assert.equal(missingUsage.estimatedCostUsd, null, "elapsed time must not fabricate API usage");
});

test("chronological order keeps equal-time delivery order and transcript text unchanged", () => {
  const storage = new MemoryStorage();
  const fragments = [
    { id: "b", speaker: "davut" as const, text: "  aynı", startMs: 1, endMs: 8 },
    { id: "a", speaker: "interlocutor" as const, text: "  aynı!", startMs: 1, endMs: 5 },
  ];
  const result = saveArchiveRecord(record({ transcripts: fragments }), storage);
  assert.deepEqual(result.records[0].transcripts, fragments);
});

test("plain-text export contains full speaker timeline, estimate caveat, no audio and safe txt filename", () => {
  const value = record({ participantName: "Ayça ablam/../<x>", transcripts: [
    { id: "later", speaker: "interlocutor", text: '<script>alert("merhaba")</script>', startMs: 2000, endMs: 2200 },
    { id: "first", speaker: "davut", text: "Selam!", startMs: 0, endMs: 1300 },
  ] });
  const exported = transcriptToText(value);
  assert.ok(exported.indexOf("Davut:\nSelam!") < exported.indexOf('<script>alert("merhaba")</script>'));
  assert.match(exported, /\[00:00\] Davut:\nSelam!/);
  assert.match(exported, /kesin ücret değildir/);
  assert.match(exported, /Ses kaydı içermez/);
  assert.match(exported, /59,5 saniye/);
  assert.match(archiveFileName(value), /^davut-Ayça-ablam-x-[\d-]+\.txt$/);
  assert.doesNotMatch(archiveFileName(value), /[<>/:]/);
});

test("invalid records cannot corrupt an existing archive", () => {
  const storage = new MemoryStorage();
  saveArchiveRecord(record(), storage);
  const raw = storage.getItem(ARCHIVE_STORAGE_KEY);
  const invalid = saveArchiveRecord(record({ id: "invalid", estimatedCostUsd: Number.POSITIVE_INFINITY }), storage);
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.code, "invalid");
  assert.equal(storage.getItem(ARCHIVE_STORAGE_KEY), raw);
});

test("v1 archive display and export group fragments without migrating or rewriting storage", () => {
  const storage = new MemoryStorage();
  const legacy = record({ transcripts: [
    { id: "b", speaker: "davut", text: "ada sen hangi futbol takımını tutuyorsun?", startMs: 28_400, endMs: 32_000 },
    { id: "a", speaker: "davut", text: "Bu ar", startMs: 28_200, endMs: 28_400 },
    { id: "c", speaker: "interlocutor", text: "Bir saniye düşünüyorum...", startMs: 34_000, endMs: 36_000 },
    { id: "d", speaker: "interlocutor", text: "Galatasaray'ı tutuyorum.", startMs: 54_000, endMs: 56_000 },
  ] });
  const raw = JSON.stringify({ version: 1, records: [legacy] });
  storage.setItem(ARCHIVE_STORAGE_KEY, raw);
  const reloaded = readArchive(storage);
  assert.equal(reloaded.ok, true);
  const text = transcriptToText(reloaded.records[0]);
  assert.match(text, /\[00:28\] Davut:\nBu arada sen hangi futbol takımını tutuyorsun\?\n\n\[00:34\] Ayça ablam:\nBir saniye düşünüyorum\.\.\.\n\n\[00:54\] Ayça ablam:\nGalatasaray'ı tutuyorum\./);
  assert.equal(storage.getItem(ARCHIVE_STORAGE_KEY), raw);
  assert.equal(storage.writes, 1, "reading and grouping must never persist transformed transcripts");
  assert.equal(reloaded.records[0].transcripts.length, 4);
});

test("archive totals count unique IDs once and preserve historical tariffs and estimates", () => {
  const old = record({ usageSeconds: 60, pricePerMinuteUsd: 0.1, estimatedCostUsd: 0.1, durationSeconds: 90 });
  const recent = record({ id: "new", usageSeconds: 120, pricePerMinuteUsd: 0.2, estimatedCostUsd: 0.4, durationSeconds: 150 });
  const totals = archiveTotals([old, recent, structuredClone(old)]);
  assert.deepEqual(totals, { conversationCount: 2, usageSeconds: 180, estimatedCostUsd: 0.5, missingUsageCount: 0, missingCostCount: 0, unconfirmedUsageCount: 0, twilioEstimatedCostUsd: 0, missingTwilioCostCount: 0, unconfirmedTwilioUsageCount: 0 });
  assert.equal(archiveCostEstimate(old), 0.1, "a later rate cannot reprice archived costs");
  assert.equal(old.pricePerMinuteUsd, 0.1);
});

test("missing API usage or tariff never invents cost, and unconfirmed reports remain explicit", () => {
  const records = [
    record({ id: "missing-usage", usageSeconds: null, estimatedCostUsd: 999, finalUsageConfirmed: false }),
    record({ id: "missing-price", usageSeconds: 10, pricePerMinuteUsd: null, estimatedCostUsd: 999 }),
    record({ id: "missing-cost", usageSeconds: 20, estimatedCostUsd: null }),
    record({ id: "unconfirmed", usageSeconds: 30, estimatedCostUsd: 0.025, finalUsageConfirmed: false }),
  ];
  assert.deepEqual(archiveTotals(records), { conversationCount: 4, usageSeconds: 60, estimatedCostUsd: 0.025, missingUsageCount: 1, missingCostCount: 3, unconfirmedUsageCount: 1, twilioEstimatedCostUsd: 0, missingTwilioCostCount: 0, unconfirmedTwilioUsageCount: 0 });
  assert.equal(archiveTotals([records[0]]).usageSeconds, null);
  assert.equal(archiveTotals([records[1]]).estimatedCostUsd, null);
  assert.deepEqual(archiveTotals([]), { conversationCount: 0, usageSeconds: 0, estimatedCostUsd: 0, missingUsageCount: 0, missingCostCount: 0, unconfirmedUsageCount: 0, twilioEstimatedCostUsd: 0, missingTwilioCostCount: 0, unconfirmedTwilioUsageCount: 0 });
});

test("zero usage is valid while nonfinite, negative and absent cost inputs are unknown", () => {
  assert.equal(archiveCostEstimate(record({ usageSeconds: 0, pricePerMinuteUsd: 0, estimatedCostUsd: 0 })), 0);
  for (const invalid of [NaN, Infinity, -1, null]) {
    assert.equal(archiveCostEstimate(record({ usageSeconds: invalid })), null);
    assert.equal(archiveCostEstimate(record({ pricePerMinuteUsd: invalid })), null);
    assert.equal(archiveCostEstimate(record({ estimatedCostUsd: invalid })), null);
  }
});

test("phone archives preserve their starting rates, isolated costs and cloned metadata", () => {
  const state = {
    ...createInitialState(), status: "ended" as const, sessionType: "phone" as const,
    localSessionId: "phone-1", participantName: "Ayça", startedAt: 65_000, endedAt: 125_000,
    usageSeconds: 60, finalUsageConfirmed: true, phone: phoneDetails(),
  };
  const archived = createArchiveRecord(state, 999)!;
  assert.equal(archived.pricePerMinuteUsd, 0.05, "a later browser rate must not reprice this phone call");
  assert.equal(archived.estimatedCostUsd, 0.05);
  assert.equal(archiveTwilioCostEstimate(archived), 0.41);
  state.phone.twilioEstimatedCostUsd = 999;
  assert.equal(archived.phone!.twilioEstimatedCostUsd, 0.41, "archive metadata must not share mutable session state");
  const storage = new MemoryStorage();
  assert.equal(saveArchiveRecord(archived, storage).ok, true);
  assert.deepEqual(readArchive(storage).records[0], archived);
  assert.equal(JSON.parse(storage.getItem(ARCHIVE_STORAGE_KEY)!).version, 1);
  const text = transcriptToText(archived);
  assert.match(text, /Görüşme türü: Telefon/);
  assert.match(text, /Tahmini OpenAI maliyeti: 0,05 USD/);
  assert.match(text, /Tahmini Twilio maliyeti: 0,41 USD/);
  assert.match(text, /son sürenin doğrulanması, faturanın doğrulandığı anlamına gelmez/i);
});

test("unanswered phone attempts can be archived without inventing talk time or API usage", () => {
  const state = {
    ...createInitialState(), status: "error" as const, sessionType: "phone" as const,
    localSessionId: "phone-unanswered", participantName: "Ayça", startedAt: null, endedAt: 90_000,
    error: "Aranan numara cevap vermedi.", message: "Aranan numara cevap vermedi.",
    phone: phoneDetails({ answeredAt: null, twilioDurationSeconds: 0, twilioEstimatedCostUsd: 0 }),
  };
  const archived = createArchiveRecord(state, 999)!;
  assert.equal(archived.startedAt, 60_000);
  assert.equal(archived.durationSeconds, 0);
  assert.equal(archived.usageSeconds, null);
  assert.equal(archived.estimatedCostUsd, null);
  assert.equal(archiveTwilioCostEstimate(archived), 0);
  assert.equal(saveArchiveRecord(archived, new MemoryStorage()).ok, true);
  assert.equal(createArchiveRecord({ ...state, status: "ending" }, 0.05), null);
  assert.equal(createArchiveRecord({ ...state, sessionType: "browser", phone: undefined }, 0.05), null);
});

test("historical v1 records without phone extensions remain unchanged on read and export", () => {
  const storage = new MemoryStorage();
  const legacyBrowser = record();
  const legacyPhone = record({ id: "legacy-phone", sessionType: "phone" });
  const raw = JSON.stringify({ version: 1, records: [legacyBrowser, legacyPhone] });
  storage.setItem(ARCHIVE_STORAGE_KEY, raw);
  const loaded = readArchive(storage);
  assert.equal(loaded.ok, true);
  for (const entry of loaded.records) {
    assert.equal(Object.hasOwn(entry, "phone"), false);
    transcriptToText(entry);
  }
  assert.equal(storage.getItem(ARCHIVE_STORAGE_KEY), raw);
  assert.equal(storage.writes, 1);
  assert.equal(archiveTwilioCostEstimate(legacyPhone), null);
  assert.equal(archiveTotals(loaded.records).missingTwilioCostCount, 1);
});

test("Twilio cost rejects missing or invalid inputs but accepts explicit zero", () => {
  const zero = record({ sessionType: "phone", phone: phoneDetails({
    twilioDurationSeconds: 0, twilioVoicePricePerMinuteUsd: 0, twilioMediaPricePerMinuteUsd: 0, twilioEstimatedCostUsd: 0,
  }) });
  assert.equal(archiveTwilioCostEstimate(zero), 0);
  const keys = ["twilioDurationSeconds", "twilioVoicePricePerMinuteUsd", "twilioMediaPricePerMinuteUsd", "twilioEstimatedCostUsd"] as const;
  for (const key of keys) for (const value of [null, -1, Infinity, NaN]) {
    const item = record({ sessionType: "phone", phone: phoneDetails({ [key]: value }) });
    assert.equal(archiveTwilioCostEstimate(item), null);
  }
  assert.equal(archiveTwilioCostEstimate(record({ phone: phoneDetails() })), null, "browser calls do not accrue Twilio costs");
  assert.match(transcriptToText(record({ sessionType: "phone", phone: phoneDetails({ twilioVoicePricePerMinuteUsd: null, twilioUsageConfirmed: false }) })), /son süre doğrulanamadı/);
});

test("phone cost totals deduplicate calls and keep unknown and unconfirmed costs explicit", () => {
  const first = record({ id: "phone-first", sessionType: "phone", phone: phoneDetails() });
  const later = record({ id: "phone-later", sessionType: "phone", phone: phoneDetails({ twilioVoicePricePerMinuteUsd: 0.8, twilioEstimatedCostUsd: 0.81, twilioUsageConfirmed: false }) });
  const unknown = record({ id: "phone-unknown", sessionType: "phone", phone: phoneDetails({ twilioEstimatedCostUsd: null }) });
  const totals = archiveTotals([record(), first, structuredClone(first), later, unknown]);
  assert.equal(totals.conversationCount, 4);
  assert.equal(totals.twilioEstimatedCostUsd, 1.22);
  assert.equal(totals.missingTwilioCostCount, 1);
  assert.equal(totals.unconfirmedTwilioUsageCount, 1);
  assert.equal(archiveTotals([unknown]).twilioEstimatedCostUsd, null);
  assert.equal(archiveTotals([record()]).twilioEstimatedCostUsd, 0);
});

test("malformed phone extensions never overwrite a sound archive", () => {
  const storage = new MemoryStorage();
  saveArchiveRecord(record(), storage);
  const raw = storage.getItem(ARCHIVE_STORAGE_KEY);
  for (const invalidPhone of [
    phoneDetails({ requestedAt: -1 }), phoneDetails({ answeredAt: 1 }),
    phoneDetails({ twilioEstimatedCostUsd: Infinity }), { ...phoneDetails(), phase: "unknown" },
    { ...phoneDetails(), twilioUsageConfirmed: "true" }, { ...phoneDetails(), twilioMediaPricePerMinuteUsd: undefined },
  ]) {
    const result = saveArchiveRecord(record({ id: "bad-phone", sessionType: "phone", phone: invalidPhone as PhoneDetails }), storage);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, "invalid");
    assert.equal(storage.getItem(ARCHIVE_STORAGE_KEY), raw);
  }
  assert.equal(saveArchiveRecord(record({ id: "wrong-type", phone: phoneDetails() }), storage).ok, false);
});

test("archive totals refresh after save, reload, deletion and clear without counting active sessions", () => {
  const storage = new MemoryStorage();
  const first = record({ usageSeconds: 60, estimatedCostUsd: 0.05 });
  const second = record({ id: "second", usageSeconds: 120, estimatedCostUsd: 0.1 });
  const saved = saveArchiveRecord(first, storage);
  assert.equal(archiveTotals(saved.records).conversationCount, 1);
  assert.equal(archiveTotals(readArchive(storage).records).usageSeconds, 60);
  const finished = saveArchiveRecord(second, storage);
  assert.equal(archiveTotals(finished.records).usageSeconds, 180);
  assert.equal(archiveTotals(saveArchiveRecord(second, storage).records).conversationCount, 2);
  const afterDelete = deleteArchiveRecord(first.id, storage);
  assert.equal(archiveTotals(afterDelete.records).estimatedCostUsd, 0.1);
  assert.equal(archiveTotals(readArchive(storage).records).usageSeconds, 120);
  assert.equal(archiveTotals(clearArchive(storage).records).conversationCount, 0);
});

function recordingMetadata(overrides: Partial<PhoneRecording> = {}): PhoneRecording {
  return { sessionId: "local-session-1", requested: true, consentConfirmed: true,
    callSid: `CA${"1".repeat(32)}`, recordingSid: null, status: "processing", stopped: false,
    channels: null, durationSeconds: null, pricePerMinuteUsd: 0.0025, estimatedCostUsd: null,
    error: null, createdAt: 100_000, updatedAt: 100_000, ...overrides };
}

test("phone archive retains recording metadata only; late completion preserves transcript and historical data", () => {
  const storage = new MemoryStorage();
  const recording = recordingMetadata();
  const initial = record({ sessionType: "phone", phone: phoneDetails({ recording }) });
  assert.equal(saveArchiveRecord(initial, storage).ok, true);
  const before = readArchive(storage).records[0];
  const ready = recordingMetadata({ recordingSid: `RE${"2".repeat(32)}`, status: "completed", channels: 2, durationSeconds: 60, estimatedCostUsd: 0.0025, updatedAt: 110_000 });
  const result = updateArchiveRecordings([ready], storage);
  assert.equal(result.ok, true);
  assert.deepEqual(result.records[0].transcripts, before.transcripts);
  assert.deepEqual({ ...result.records[0], phone: undefined }, { ...before, phone: undefined });
  assert.equal(readArchive(storage).records[0].phone?.recording?.recordingSid, ready.recordingSid);
  assert.doesNotMatch(storage.getItem(ARCHIVE_STORAGE_KEY)!, /https:|base64|authToken|audioBytes/);
  const count = storage.writes;
  assert.equal(updateArchiveRecordings([ready], storage).ok, true);
  assert.equal(storage.writes, count, "Identical metadata does not rewrite storage");
});

test("late recording metadata never attaches to legacy/browser records or another call", () => {
  const storage = new MemoryStorage();
  saveArchiveRecord(record(), storage);
  const old = storage.getItem(ARCHIVE_STORAGE_KEY);
  assert.equal(updateArchiveRecordings([recordingMetadata()], storage).ok, true);
  assert.equal(storage.getItem(ARCHIVE_STORAGE_KEY), old);
  const phoneStore = new MemoryStorage();
  saveArchiveRecord(record({ sessionType: "phone", phone: phoneDetails({ recording: recordingMetadata() }) }), phoneStore);
  for (const next of [recordingMetadata({ callSid: `CA${"3".repeat(32)}` }), recordingMetadata({ callSid: null })]) {
    const result = updateArchiveRecordings([next], phoneStore);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, "conflict");
  }
  assert.equal(readArchive(phoneStore).records[0].phone?.recording?.status, "processing");
});

test("known Recording SID cannot be swapped; stale callbacks cannot restore a deleted recording", () => {
  const storage = new MemoryStorage();
  const previous = recordingMetadata({ recordingSid: `RE${"4".repeat(32)}`, status: "deleted", updatedAt: 120_000 });
  saveArchiveRecord(record({ sessionType: "phone", phone: phoneDetails({ recording: previous }) }), storage);
  assert.equal(updateArchiveRecordings([{ ...previous, recordingSid: `RE${"5".repeat(32)}` }], storage).ok, false);
  assert.equal(updateArchiveRecordings([{ ...previous, status: "completed", updatedAt: 130_000 }], storage).ok, true);
  assert.equal(readArchive(storage).records[0].phone?.recording?.status, "deleted");
});

test("initial unknown recording IDs are filled only from matching server session metadata", () => {
  const storage = new MemoryStorage();
  saveArchiveRecord(record({ sessionType: "phone", phone: phoneDetails({ recording: recordingMetadata({ callSid: null }) }) }), storage);
  assert.equal(updateArchiveRecordings([recordingMetadata({ updatedAt: 120_000 })], storage).ok, true);
  assert.equal(readArchive(storage).records[0].phone?.recording?.callSid, recordingMetadata().callSid);
  const invalid = record({ sessionType: "phone", phone: phoneDetails({ recording: recordingMetadata({ sessionId: "different-session" }) }) });
  assert.equal(saveArchiveRecord(invalid, new MemoryStorage()).ok, false);
});

test("recording refresh preserves corrupt archive and reports write errors", () => {
  const storage = new MemoryStorage(); storage.setItem(ARCHIVE_STORAGE_KEY, "corrupt");
  assert.equal(updateArchiveRecordings([recordingMetadata()], storage).ok, false);
  assert.equal(storage.getItem(ARCHIVE_STORAGE_KEY), "corrupt");
  const valid = new MemoryStorage();
  saveArchiveRecord(record({ sessionType: "phone", phone: phoneDetails({ recording: recordingMetadata() }) }), valid);
  valid.setItem = () => { throw new DOMException("quota", "QuotaExceededError"); };
  const result = updateArchiveRecordings([recordingMetadata({ updatedAt: 120_000, status: "completed" })], valid);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "quota");
});

test("local WAV/MP3 metadata survives reload without audio, paths or a Twilio Recording SID", () => {
  const storage = new MemoryStorage();
  const id = "10000000-0000-4000-8000-000000000001";
  const initial = recordingMetadata({ sessionId: id, storage: "local", fileId: id, format: null, partial: false, warning: null, callSid: null, pricePerMinuteUsd: null });
  assert.equal(saveArchiveRecord(record({ id, sessionType: "phone", phone: phoneDetails({ recording: initial }) }), storage).ok, true);
  const ready = { ...initial, status: "completed" as const, format: "wav" as const, partial: true, warning: "FFmpeg bulunamadı; WAV korundu.", channels: 2, durationSeconds: 30, updatedAt: 120_000, audioBytes: "not-allowed", filePath: "/private/recording.wav" };
  const updated = updateArchiveRecordings([ready], storage);
  assert.equal(updated.ok, true);
  const saved = readArchive(storage).records[0];
  assert.equal(saved.phone?.recording?.storage, "local");
  assert.equal(saved.phone?.recording?.recordingSid, null);
  assert.equal(saved.phone?.recording?.fileId, id);
  assert.equal(saved.phone?.recording?.format, "wav");
  assert.equal(saved.phone?.recording?.partial, true);
  assert.equal(saved.transcripts.length, 2);
  assert.doesNotMatch(storage.getItem(ARCHIVE_STORAGE_KEY)!, /audioBytes|filePath|private\/recording/);
  assert.equal(updateArchiveRecordings([{ ...ready, format: "mp3", updatedAt: 130_000 }], storage).ok, true);
  assert.equal(readArchive(storage).records[0].phone?.recording?.format, "mp3");
});

test("local recording identity cannot become Twilio or another file; legacy metadata is not migrated", () => {
  const storage = new MemoryStorage();
  const id = "10000000-0000-4000-8000-000000000001";
  const local = recordingMetadata({ sessionId: id, storage: "local", fileId: id, format: "mp3", partial: false, warning: null });
  assert.equal(saveArchiveRecord(record({ id, sessionType: "phone", phone: phoneDetails({ recording: local }) }), storage).ok, true);
  assert.equal(updateArchiveRecordings([{ ...local, storage: "twilio" }], storage).ok, false);
  assert.equal(updateArchiveRecordings([{ ...local, fileId: "20000000-0000-4000-8000-000000000002" }], storage).ok, false);
  assert.equal(updateArchiveRecordings([{ ...local, recordingSid: `RE${"3".repeat(32)}` }], storage).ok, false);
  assert.equal(updateArchiveRecordings([{ ...local, fileId: "../another-file" }], storage).ok, false);
  assert.equal(updateArchiveRecordings([{ ...local, status: "deleted", updatedAt: 130_000 }], storage).ok, true);
  assert.equal(updateArchiveRecordings([{ ...local, status: "completed", updatedAt: 140_000 }], storage).ok, true);
  assert.equal(readArchive(storage).records[0].phone?.recording?.status, "deleted");
  const legacy = new MemoryStorage();
  saveArchiveRecord(record({ sessionType: "phone", phone: phoneDetails({ recording: recordingMetadata() }) }), legacy);
  const before = legacy.getItem(ARCHIVE_STORAGE_KEY);
  updateArchiveRecordings([local], legacy);
  assert.equal(legacy.getItem(ARCHIVE_STORAGE_KEY), before);
  assert.equal(readArchive(legacy).records[0].phone?.recording?.storage, undefined);
});
