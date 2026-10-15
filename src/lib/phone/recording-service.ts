import { RequestError } from "../server/http";
import type { PhoneServerConfig } from "./config";
import { createRecordingProvider, isTwilioResourceNotFound, RECORDING_MEDIA_LIMIT, type ProviderRecording, type RecordingMedia, type RecordingProvider } from "./recording-provider";
import { createMemoryRecordingStore, type RecordingStore } from "./recording-store";
import type { PhoneRecording } from "./recording-types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CALL_SID = /^CA[0-9a-f]{32}$/i;
const RECORDING_SID = /^RE[0-9a-f]{32}$/i;
const terminal = new Set<PhoneRecording["status"]>(["completed", "absent", "deleted"]);
const messages = {
  refresh: "Ses kaydının güncel durumu Twilio’dan alınamadı. Tekrar deneyin.",
  stop: "Ses kaydının durduğu doğrulanamadı. Tekrar deneyin; gerekirse görüşmeyi bitirin.",
  delete: "Ses kaydı Twilio’dan silinemedi. Yerel bağlantı korundu; tekrar deneyin.",
} as const;

/** Stores consented call-recording metadata only. It deliberately has no recording-create method. */
export class PhoneRecordingService {
  private records: Map<string, PhoneRecording>;
  private readonly store: RecordingStore;
  private readonly provider: RecordingProvider;
  private readonly now: () => number;
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly unpersistedDeletes = new Set<string>();

  constructor(private readonly config: PhoneServerConfig, deps: { store?: RecordingStore; provider?: RecordingProvider; now?: () => number } = {}) {
    this.store = deps.store ?? createMemoryRecordingStore();
    this.provider = deps.provider ?? createRecordingProvider(config);
    this.now = deps.now ?? Date.now;
    try { this.records = new Map(this.store.read().map((r) => [r.sessionId, r])); }
    catch { throw new RequestError(503, "RECORDING_STORE_UNAVAILABLE", "Ses kaydı bilgileri güvenli biçimde okunamadı."); }
  }

  reserve(sessionId: string): PhoneRecording {
    if (!UUID.test(sessionId)) throw new RequestError(400, "INVALID_SESSION", "Görüşme kimliği geçersiz.");
    const existing = this.get(sessionId);
    if (existing) return existing;
    const time = this.now();
    const record: PhoneRecording = {
      sessionId, requested: true, consentConfirmed: true, callSid: null, recordingSid: null,
      status: "requested", stopped: false, channels: null, durationSeconds: null,
      pricePerMinuteUsd: this.config.twilioRecordingPricePerMinuteUsd ?? null,
      estimatedCostUsd: null, error: null, createdAt: time, updatedAt: time,
    };
    this.save(record); // Must succeed before the manager creates a paid call.
    return this.require(sessionId);
  }

  bindCall(sessionId: string, callSid: string): void {
    const row = this.require(sessionId);
    if (!CALL_SID.test(callSid) || row.callSid !== null && row.callSid !== callSid ||
        [...this.records.values()].some((r) => r.sessionId !== sessionId && r.callSid === callSid)) {
      throw new RequestError(409, "RECORDING_CALL_MISMATCH", "Ses kaydı başka bir görüşmeyle eşleştirilemez.");
    }
    if (row.callSid === callSid) return;
    this.save({ ...row, callSid });
  }

  get(sessionId: string): PhoneRecording | null {
    const row = this.records.get(sessionId);
    return row ? structuredClone(row) : null;
  }

  list(): PhoneRecording[] { return [...this.records.values()].map((r) => structuredClone(r)); }

  markEnded(sessionId: string, answered: boolean): void {
    const row = this.get(sessionId);
    if (!row || terminal.has(row.status)) return;
    this.save({ ...row, stopped: true, status: !answered && !row.recordingSid ? "absent" : "processing" });
  }

  async callback(sessionId: string, params: Record<string, string>): Promise<void> {
    return this.serial(sessionId, async () => {
      const row = this.require(sessionId);
      const sid = params.RecordingSid;
      if (!row.callSid) throw new RequestError(409, "RECORDING_CALL_PENDING", "Görüşme kimliği henüz doğrulanmadı.");
      if (params.AccountSid !== this.config.accountSid || params.CallSid !== row.callSid || !RECORDING_SID.test(sid ?? "") ||
          row.recordingSid !== null && row.recordingSid !== sid || this.sidUsedElsewhere(sessionId, sid)) {
        throw new RequestError(403, "RECORDING_CALLBACK_MISMATCH", "Ses kaydı bildirimi bu görüşmeyle eşleşmiyor.");
      }
      if (!["in-progress", "completed", "absent"].includes(params.RecordingStatus)) {
        throw new RequestError(400, "INVALID_RECORDING_STATUS", "Ses kaydı bildirimi geçersiz.");
      }
      if (row.status === "deleted") return;
      this.apply(sessionId, {
        accountSid: params.AccountSid, callSid: params.CallSid, sid,
        status: params.RecordingStatus,
        channels: params.RecordingChannels === "1" ? 1 : params.RecordingChannels === "2" ? 2 : null,
        duration: params.RecordingDuration ?? null,
      });
    });
  }

  refresh(sessionId: string): Promise<PhoneRecording> {
    return this.operation(sessionId, "refresh", () => this.refreshUnlocked(sessionId));
  }

  stop(sessionId: string): Promise<PhoneRecording> {
    return this.operation(sessionId, "stop", () => this.stopUnlocked(sessionId));
  }

  delete(sessionId: string): Promise<PhoneRecording> {
    return this.operation(sessionId, "delete", async () => {
      let row = this.require(sessionId);
      if (row.status === "deleted") return this.persistDeleted(row);
      if (!terminal.has(row.status) && !row.stopped) row = await this.stopUnlocked(sessionId);
      row = await this.refreshUnlocked(sessionId);
      if (row.status === "deleted") return row;
      if (!row.recordingSid) throw new RequestError(409, "RECORDING_NOT_READY", "Ses kaydının kimliği henüz hazır değil. Silme tamamlanmadı; biraz sonra tekrar deneyin.");
      // The SID was previously associated with this exact registered call/account.
      let removed: boolean;
      try { removed = await this.provider.remove(row.recordingSid); }
      catch (error) {
        if (!await this.confirmAbsent(row, error)) throw error;
        removed = true;
      }
      if (!removed) throw new Error("Delete not confirmed");
      this.markDeleted(sessionId);
      return this.require(sessionId);
    });
  }

  media(sessionId: string, channels: 1 | 2): Promise<RecordingMedia> {
    return this.serial(sessionId, async () => {
      const row = this.require(sessionId);
      if (row.status !== "completed" || !row.recordingSid) throw new RequestError(409, "RECORDING_NOT_READY", "Ses kaydı henüz dinlemeye hazır değil.");
      try {
        const result = await this.provider.media(row.recordingSid, channels);
        if (!result.bytes.byteLength || result.bytes.byteLength > RECORDING_MEDIA_LIMIT || result.contentType !== "audio/mpeg") throw new Error("Invalid media");
        return result;
      } catch (error) {
        if (error instanceof RequestError && error.code === "RECORDING_DUAL_UNAVAILABLE") throw error;
        throw new RequestError(502, "RECORDING_MEDIA_FAILED", "Ses kaydı Twilio’dan alınamadı. Biraz sonra tekrar deneyin.");
      }
    });
  }

  private async stopUnlocked(sessionId: string): Promise<PhoneRecording> {
    const row = this.require(sessionId);
    if (terminal.has(row.status) || row.stopped) return row;
    if (!row.callSid) throw new RequestError(409, "RECORDING_CALL_PENDING", "Görüşme henüz başlamadı. Kaydı durdurmak için görüşme kimliği bekleniyor.");
    const response = await this.provider.stop(row.callSid, row.recordingSid);
    // Twilio.CURRENT is allowed only for this known call's single OutboundAPI recording.
    this.verify(row, response, row.recordingSid === null);
    if (!["stopped", "processing", "completed", "absent"].includes(response.status)) throw new Error("Stop not confirmed");
    const actualSid = RECORDING_SID.test(response.sid) ? response.sid : row.recordingSid;
    this.save({ ...this.require(sessionId), recordingSid: actualSid, stopped: true, status: "processing", error: null });
    if (actualSid) this.apply(sessionId, { ...response, sid: actualSid });
    return this.require(sessionId);
  }

  private async refreshUnlocked(sessionId: string): Promise<PhoneRecording> {
    const row = this.require(sessionId);
    if (row.status === "deleted") return this.persistDeleted(row);
    if (!row.callSid) return row;
    if (row.recordingSid) {
      let response: ProviderRecording;
      try { response = await this.provider.fetch(row.recordingSid); }
      catch (error) {
        if (!await this.confirmAbsent(row, error)) throw error;
        this.markDeleted(sessionId);
        return this.require(sessionId);
      }
      this.verify(this.require(sessionId), response);
      this.apply(sessionId, response);
    } else {
      const records = await this.provider.list(row.callSid);
      if (records.length > 1) throw new RequestError(409, "RECORDING_AMBIGUOUS", "Bu görüşmede birden fazla ses kaydı bulundu. Otomatik eşleştirme yapılmadı.");
      if (records.length === 1) {
        this.verify(this.require(sessionId), records[0]);
        this.apply(sessionId, records[0]);
      } else if (row.error) this.save({ ...this.require(sessionId), error: null });
    }
    return this.require(sessionId);
  }

  private verify(row: PhoneRecording, response: ProviderRecording, allowCurrent = false): void {
    if (response.accountSid !== this.config.accountSid || response.callSid !== row.callSid ||
        !(RECORDING_SID.test(response.sid) || allowCurrent && response.sid === "Twilio.CURRENT") ||
        row.recordingSid !== null && response.sid !== row.recordingSid || this.sidUsedElsewhere(row.sessionId, response.sid)) {
      throw new RequestError(403, "RECORDING_PROVIDER_MISMATCH", "Twilio ses kaydı bu görüşmeyle eşleşmiyor. İşlem yapılmadı.");
    }
  }

  private apply(sessionId: string, response: ProviderRecording): void {
    const row = this.require(sessionId);
    if (row.status === "deleted") return;
    const mapped: PhoneRecording["status"] | null = response.status === "paused" || response.status === "stopped" ? "processing" :
      ["in-progress", "processing", "completed", "absent", "deleted"].includes(response.status) ? response.status as PhoneRecording["status"] : null;
    if (!mapped) throw new RequestError(502, "INVALID_RECORDING_STATUS", "Twilio ses kaydının durumunu doğrulayamadı.");
    // Ignore the entire stale payload: its duration/channel counts are not final either.
    if (row.status === "completed" && !["completed", "deleted"].includes(mapped)) return;
    if (mapped === "deleted") { this.markDeleted(sessionId); return; }
    let status = mapped;
    if (row.stopped && status === "in-progress") status = "processing";
    const duration = response.duration !== null && /^\d+$/.test(response.duration) ? Number(response.duration) : null;
    const durationSeconds = duration !== null && Number.isSafeInteger(duration) ? duration : row.durationSeconds;
    this.save({
      ...row, recordingSid: response.sid, status,
      stopped: row.stopped || terminal.has(status) || ["stopped", "paused"].includes(response.status),
      channels: response.channels === 1 || response.channels === 2 ? response.channels : row.channels,
      durationSeconds,
      estimatedCostUsd: durationSeconds !== null && row.pricePerMinuteUsd !== null ? Math.ceil(durationSeconds / 60) * row.pricePerMinuteUsd : row.estimatedCostUsd,
      error: status === "absent" ? "Twilio bu görüşme için kullanılabilir bir ses kaydı oluşturamadı." : null,
    });
  }

  private sidUsedElsewhere(sessionId: string, sid: string): boolean {
    return [...this.records.values()].some((r) => r.sessionId !== sessionId && r.recordingSid === sid);
  }

  private require(sessionId: string): PhoneRecording {
    const row = this.get(sessionId);
    if (!row) throw new RequestError(404, "RECORDING_NOT_FOUND", "Bu görüşmeye ait ses kaydı yok.");
    return row;
  }

  private save(record: PhoneRecording): void {
    const updated = { ...record, updatedAt: this.now() };
    const next = new Map(this.records);
    next.set(record.sessionId, updated);
    try { this.store.write([...next.values()]); }
    catch { throw new RequestError(503, "RECORDING_STORE_UNAVAILABLE", "Ses kaydı bilgileri güvenli biçimde saklanamadı. İşlem durumu yeniden doğrulanmalı."); }
    this.records = next;
    this.unpersistedDeletes.clear();
  }

  private async confirmAbsent(row: PhoneRecording, error: unknown): Promise<boolean> {
    return !!row.callSid && !!row.recordingSid && isTwilioResourceNotFound(error) &&
      !!this.provider.verifyAbsent && await this.provider.verifyAbsent(row.callSid, row.recordingSid);
  }

  private markDeleted(sessionId: string): void {
    const row: PhoneRecording = { ...this.require(sessionId), status: "deleted", stopped: true, error: null, updatedAt: this.now() };
    try { this.save(row); }
    catch (error) {
      // Provider deletion is irreversible and already verified. Preserve that fact in memory
      // even if the disk is full; a later operation retries the metadata write.
      this.records.set(sessionId, row);
      this.unpersistedDeletes.add(sessionId);
      throw error;
    }
  }

  private persistDeleted(row: PhoneRecording): PhoneRecording {
    if (this.unpersistedDeletes.has(row.sessionId)) this.save(row);
    return this.require(row.sessionId);
  }

  private async serial<T>(sessionId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.pending.get(sessionId);
    const task = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(action);
    this.pending.set(sessionId, task);
    try { return await task; } finally { if (this.pending.get(sessionId) === task) this.pending.delete(sessionId); }
  }

  private operation(sessionId: string, kind: keyof typeof messages, action: () => Promise<PhoneRecording>): Promise<PhoneRecording> {
    return this.serial(sessionId, async () => {
      try { return await action(); } catch (error) {
        const failure = error instanceof RequestError ? error : new RequestError(502, `RECORDING_${kind.toUpperCase()}_FAILED`, messages[kind]);
        const row = this.get(sessionId);
        if (row && row.status !== "deleted" && failure.status !== 403) this.save({ ...row, error: failure.message });
        throw failure;
      }
    });
  }
}
