import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { RequestError } from "../server/http";
import type { PhoneRecording } from "./recording-types";

export interface RecordingStore {
  read(): PhoneRecording[];
  write(records: PhoneRecording[]): void;
}

export function createMemoryRecordingStore(): RecordingStore {
  let records: PhoneRecording[] = [];
  return {
    read: () => structuredClone(records),
    write: (value) => { records = structuredClone(value); },
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SID = { call: /^CA[0-9a-f]{32}$/i, recording: /^RE[0-9a-f]{32}$/i };
const statuses = new Set(["requested", "in-progress", "processing", "completed", "absent", "deleted", "error"]);
const nullableNumber = (value: unknown) => value === null || typeof value === "number" && Number.isFinite(value) && value >= 0;

/** An explicit field list prevents unrelated session data reaching the registry. */
function metadata(value: unknown): PhoneRecording {
  if (!value || typeof value !== "object") throw new Error("Invalid recording metadata");
  const r = value as PhoneRecording;
  if (!UUID.test(r.sessionId) || r.requested !== true || r.consentConfirmed !== true ||
      r.callSid !== null && !SID.call.test(r.callSid) || r.recordingSid !== null && !SID.recording.test(r.recordingSid) ||
      !statuses.has(r.status) || typeof r.stopped !== "boolean" ||
      ![null, 1, 2].includes(r.channels) || !nullableNumber(r.durationSeconds) ||
      !nullableNumber(r.pricePerMinuteUsd) || !nullableNumber(r.estimatedCostUsd) ||
      r.recordingSid !== null && r.callSid === null || r.status === "completed" && (!r.callSid || !r.recordingSid) ||
      !(r.error === null || typeof r.error === "string" && r.error.length <= 500) ||
      !Number.isFinite(r.createdAt) || !Number.isFinite(r.updatedAt)) throw new Error("Invalid recording metadata");
  return {
    sessionId: r.sessionId, requested: true, consentConfirmed: true,
    callSid: r.callSid, recordingSid: r.recordingSid, status: r.status, stopped: r.stopped,
    channels: r.channels, durationSeconds: r.durationSeconds, pricePerMinuteUsd: r.pricePerMinuteUsd,
    estimatedCostUsd: r.estimatedCostUsd, error: r.error, createdAt: r.createdAt, updatedAt: r.updatedAt,
  };
}

function collection(values: unknown[]): PhoneRecording[] {
  const records = values.map(metadata);
  for (const key of ["sessionId", "callSid", "recordingSid"] as const) {
    const identifiers = records.map((r) => r[key]?.toLowerCase()).filter((id) => id !== undefined);
    if (new Set(identifiers).size !== identifiers.length) throw new Error("Duplicate registry identifier");
  }
  return records;
}

/** Only recording identifiers/statuses are persisted; never audio, names, phone numbers or credentials. */
export function createFileRecordingStore(projectRoot: string): RecordingStore {
  const directory = join(projectRoot, ".davut");
  const path = join(directory, "recordings.json");
  const ensurePrivate = () => {
    if (!existsSync(directory)) mkdirSync(directory, { mode: 0o700 });
    const dir = lstatSync(directory);
    if (!dir.isDirectory() || dir.isSymbolicLink() || process.getuid && dir.uid !== process.getuid()) throw new Error("Unsafe recording directory");
    chmodSync(directory, 0o700);
    if (existsSync(path)) {
      const file = lstatSync(path);
      if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1 || process.getuid && file.uid !== process.getuid()) throw new Error("Unsafe recording registry");
      if (file.size > 4_194_304) throw new Error("Recording registry is too large");
      chmodSync(path, 0o600);
    }
  };
  return {
    read() {
      try {
        ensurePrivate();
        if (!existsSync(path)) return [];
        const data = JSON.parse(readFileSync(path, "utf8"));
        if (data.version !== 1 || !Array.isArray(data.recordings) || data.recordings.length > 10_000) throw new Error("Invalid registry");
        return collection(data.recordings);
      } catch {
        throw new RequestError(503, "RECORDING_STORE_UNAVAILABLE", "Ses kaydı dizini güvenli biçimde okunamadı. Kayıt başlatılmadı.");
      }
    },
    write(records) {
      let temporary: string | null = null;
      try {
        ensurePrivate();
        const serialized = JSON.stringify({ version: 1, recordings: collection(records) });
        if (records.length > 10_000 || Buffer.byteLength(serialized) > 4_194_304) throw new Error("Registry full");
        temporary = join(directory, `.recordings-${randomUUID()}.tmp`);
        const fd = openSync(temporary, "wx", 0o600);
        try { writeFileSync(fd, serialized, "utf8"); fsyncSync(fd); } finally { closeSync(fd); }
        renameSync(temporary, path);
        temporary = null;
      } catch {
        throw new RequestError(503, "RECORDING_STORE_UNAVAILABLE", "Ses kaydı bilgileri güvenli biçimde saklanamadı. İşlem doğrulanamadı.");
      } finally {
        if (temporary) { try { unlinkSync(temporary); } catch { /* No content or paths are logged. */ } }
      }
    },
  };
}
