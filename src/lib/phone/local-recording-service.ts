import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, realpath, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { RequestError } from "../server/http";
import type { PhoneRecording } from "./recording-types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CALL_SID = /^CA[0-9a-f]{32}$/i;
const MAX_SAMPLES = 8000 * 60 * 10;
const MAX_MEDIA_BYTES = 24 * 1024 * 1024;
const statuses = new Set(["requested", "in-progress", "processing", "completed", "absent", "deleted", "error"]);
const ownedFiles = ["audio.journal", "audio.wav", "audio.mp3", "audio.wav.tmp", "audio.mp3.tmp"];
const warningPlayback = "Davut’un kanalı Twilio’ya gönderilen sesi içerir; telefon hattında gerçekten duyulan sesle birebir aynı olduğu doğrulanmış değildir.";
const issue = (code: string, message: string, status = 503) => new RequestError(status, code, message);

type WorkerState = {
  worker: Worker;
  ready: Promise<void>;
  finished: Promise<void>;
  resolveFinish: () => void;
  pendingBytes: number;
  startedAt: number | null;
  inputOffset: number | null;
  outputEnd: number;
  finishing: boolean;
  failed: boolean;
  readyTimer: ReturnType<typeof setTimeout> | null;
  finishTimer: ReturnType<typeof setTimeout> | null;
};
export interface LocalRecordingOptions {
  directory?: string;
  now?: () => number;
  monotonicNow?: () => number;
  ffmpegPath?: string;
  maxQueuedBytes?: number;
}

/** Local recording metadata contains identifiers/status only; audio never enters localStorage. */
export class LocalRecordingService {
  private readonly directory: string;
  private readonly now: () => number;
  private readonly clock: () => number;
  private readonly options: LocalRecordingOptions;
  private readonly records = new Map<string, PhoneRecording>();
  private readonly workers = new Map<string, WorkerState>();
  private readonly writes = new Map<string, Promise<void>>();
  private initialization: Promise<void> | null = null;
  private readonly mutations = new Map<string, Promise<unknown>>();
  private readonly recoveryQueue: string[] = [];
  private recovering: Promise<void> | null = null;
  private shuttingDown = false;

  constructor(options: LocalRecordingOptions = {}) {
    this.options = options;
    this.directory = resolve(options.directory ?? join(homedir(), "Documents", "Davut", "Kayitlar"));
    this.now = options.now ?? Date.now;
    this.clock = options.monotonicNow ?? (() => performance.now());
  }
  initialize(): Promise<void> {
    this.initialization ??= this.load();
    return this.initialization;
  }
  get(id: string): PhoneRecording | null { const value = this.records.get(id); return value ? structuredClone(value) : null; }
  list(): PhoneRecording[] { return [...this.records.values()].map((value) => structuredClone(value)); }
  private require(id: string): PhoneRecording {
    if (!UUID.test(id) || !this.records.has(id)) throw issue("RECORDING_NOT_FOUND", "Ses kaydı bulunamadı.", 404);
    return this.records.get(id)!;
  }
  private folder(id: string): string {
    if (!UUID.test(id)) throw issue("RECORDING_INVALID_ID", "Ses kaydı kimliği geçersiz.", 400);
    return join(this.directory, id);
  }
  private async safeDirectory(path: string): Promise<void> {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || process.getuid && stat.uid !== process.getuid()) throw new Error("Unsafe directory");
    // Reject redirection through parent symlinks, including after startup.
    if (await realpath(path) !== resolve(path)) throw new Error("Unsafe directory path");
    await chmod(path, 0o700);
  }
  private async safeFile(path: string, optional = false): Promise<boolean> {
    try {
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || process.getuid && stat.uid !== process.getuid()) throw new Error("Unsafe file");
      if (/audio\.(mp3|wav)$/.test(path) && stat.size === 0) throw new Error("Empty recording file");
      if (stat.size > MAX_MEDIA_BYTES && !path.endsWith("audio.journal")) throw new Error("Recording too large");
      await chmod(path, 0o600);
      return true;
    } catch (error) { if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  }
  private async createDirectory(): Promise<void> {
    // Walk each component so recursive mkdir cannot follow a user-created symlink.
    const missing: string[] = [];
    let current = this.directory;
    while (true) {
      try {
        const stat = await lstat(current);
        if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(current) !== resolve(current)) throw new Error("Unsafe directory path");
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        missing.push(current); const parent = dirname(current);
        if (parent === current) throw new Error("Invalid directory");
        current = parent;
      }
    }
    for (const path of missing.reverse()) await mkdir(path, { mode: 0o700 });
    await this.safeDirectory(this.directory);
  }
  private async readManifest(id: string): Promise<PhoneRecording> {
    const folder = this.folder(id); await this.safeDirectory(folder);
    const path = join(folder, "metadata.json"); await this.safeFile(path);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    let input: unknown;
    try { if ((await file.stat()).size > 8192) throw new Error("Manifest too large"); input = JSON.parse(await file.readFile("utf8")); } finally { await file.close(); }
    const r = input as PhoneRecording;
    if (!r || r.sessionId !== id || r.fileId !== id || r.storage !== "local" || r.requested !== true || r.consentConfirmed !== true ||
      !statuses.has(r.status) || r.recordingSid !== null || (r.callSid !== null && !CALL_SID.test(r.callSid)) ||
      ![null, "mp3", "wav"].includes(r.format ?? null) || typeof r.stopped !== "boolean" ||
      !Number.isFinite(r.createdAt) || !Number.isFinite(r.updatedAt)) throw new Error("Invalid manifest");
    return this.clean(r);
  }
  private clean(r: PhoneRecording): PhoneRecording {
    return { sessionId: r.sessionId, fileId: r.sessionId, storage: "local", requested: true, consentConfirmed: true,
      callSid: r.callSid, recordingSid: null, status: r.status, stopped: r.stopped, channels: r.channels === 2 ? 2 : null,
      durationSeconds: typeof r.durationSeconds === "number" && Number.isFinite(r.durationSeconds) && r.durationSeconds >= 0 ? r.durationSeconds : null,
      pricePerMinuteUsd: null, estimatedCostUsd: null, error: typeof r.error === "string" ? r.error.slice(0, 500) : null,
      createdAt: r.createdAt, updatedAt: r.updatedAt, format: r.format === "mp3" || r.format === "wav" ? r.format : null,
      partial: r.partial === true, warning: typeof r.warning === "string" ? r.warning.slice(0, 1000) : null };
  }
  private persist(id: string): Promise<void> {
    const value = this.clean(this.require(id));
    const prior = this.writes.get(id) ?? Promise.resolve();
    const write = prior.catch(() => undefined).then(async () => {
      const folder = this.folder(id); await this.safeDirectory(this.directory); await this.safeDirectory(folder);
      const path = join(folder, "metadata.json"); await this.safeFile(path, true);
      const temporary = join(folder, `.metadata-${randomUUID()}.tmp`);
      const file = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try { await file.writeFile(JSON.stringify(value)); await file.sync(); } finally { await file.close(); }
      try { await rename(temporary, path); } finally { await unlink(temporary).catch(() => undefined); }
    });
    this.writes.set(id, write);
    void write.catch(() => {
      const record = this.records.get(id);
      if (record && record.status !== "deleted") { record.error = "Yerel kayıt bilgileri diske yazılamadı. Kayıt durumu doğrulanamadı."; record.status = "error"; }
    });
    return write;
  }
  private async load(): Promise<void> {
    try {
      try { await this.safeDirectory(this.directory); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
      const entries = await readdir(this.directory);
      if (entries.length > 10000) throw new Error("Too many records");
      for (const id of entries.filter((name) => UUID.test(name))) {
        const record = await this.readManifest(id);
        this.records.set(id, record);
        if (["requested", "in-progress", "processing", "error"].includes(record.status)) {
          const journal = join(this.folder(id), "audio.journal");
          if (await this.safeFile(journal, true)) {
            record.partial = true; record.status = "processing"; record.stopped = true;
            record.warning = "Sunucu kesintisinden sonra kısmi kayıt kurtarılıyor. " + warningPlayback;
            await this.persist(id);
            this.recoveryQueue.push(id);
          } else { record.status = "absent"; record.error = "Kurtarılabilir ses dosyası bulunamadı."; await this.persist(id); }
        }
      }
      this.recovering = this.recoverPending();
    } catch { throw issue("RECORDING_STORE_UNAVAILABLE", "Yerel kayıt dizini güvenli biçimde okunamadı."); }
  }
  private async recoverPending(): Promise<void> {
    // One recovery worker at a time keeps startup CPU and memory bounded.
    while (!this.shuttingDown && this.recoveryQueue.length) {
      const id = this.recoveryQueue.shift()!;
      if (this.records.get(id)?.status !== "processing") continue;
      const state = this.launch(id, true);
      await state.finished;
    }
  }
  async reserve(id: string): Promise<PhoneRecording> {
    await this.initialize();
    if (this.shuttingDown) throw issue("RECORDING_SERVICE_STOPPING", "Kayıt sunucusu kapanıyor.");
    if (!UUID.test(id)) throw issue("RECORDING_INVALID_ID", "Ses kaydı kimliği geçersiz.", 400);
    if (this.records.has(id)) throw issue("RECORDING_EXISTS", "Bu görüşme için zaten bir kayıt var.", 409);
    try {
      await this.createDirectory();
      await mkdir(this.folder(id), { mode: 0o700 });
      const now = this.now();
      const record: PhoneRecording = { sessionId: id, requested: true, consentConfirmed: true, callSid: null, recordingSid: null,
        storage: "local", fileId: id, format: null, partial: false, warning: warningPlayback,
        status: "requested", stopped: false, channels: 2, durationSeconds: null, pricePerMinuteUsd: null,
        estimatedCostUsd: null, error: null, createdAt: now, updatedAt: now };
      this.records.set(id, record);
      await this.persist(id);
      const state = this.launch(id, false); await state.ready;
      return this.get(id)!;
    } catch (error) {
      if (error instanceof RequestError) throw error;
      throw issue("RECORDING_STORE_UNAVAILABLE", "Yerel ses dosyası oluşturulamadı. Kayıtlı arama başlatılmadı.");
    }
  }
  bindCall(id: string, callSid: string): void {
    const record = this.require(id);
    if (!CALL_SID.test(callSid) || record.callSid && record.callSid !== callSid || [...this.records.values()].some((other) => other.sessionId !== id && other.callSid === callSid)) throw issue("RECORDING_CALL_MISMATCH", "Kayıt görüşmeyle eşleştirilemedi.", 409);
    if (record.callSid === callSid) return;
    record.callSid = callSid; record.updatedAt = this.now(); void this.persist(id).catch(() => undefined);
  }
  start(id: string): void {
    const record = this.require(id); const state = this.workers.get(id);
    if (!state || state.finishing || state.startedAt !== null || record.status === "deleted") return;
    state.startedAt = this.clock(); record.status = "in-progress"; record.updatedAt = this.now();
    void this.persist(id).catch(() => undefined);
  }
  private elapsed(state: WorkerState): number { return Math.max(0, Math.min(MAX_SAMPLES, Math.round((this.clock() - (state.startedAt ?? this.clock())) * 8))); }
  input(id: string, base64: string, timestampMs: number | null): void {
    const state = this.workers.get(id);
    if (!state || state.startedAt === null || state.finishing || state.failed) return;
    const length = this.audioLength(base64);
    if (!length) return;
    const arrival = this.elapsed(state);
    const timestamp = timestampMs !== null && Number.isFinite(timestampMs) && timestampMs >= 0 ? Math.round(timestampMs * 8) : null;
    if (timestamp !== null && state.inputOffset === null) state.inputOffset = Math.max(0, arrival - length) - timestamp;
    const start = timestamp === null ? Math.max(0, arrival - length) : Math.max(0, timestamp + state.inputOffset!);
    this.capture(id, state, 0, base64, start, arrival, length);
  }
  output(id: string, base64: string): void {
    const state = this.workers.get(id);
    if (!state || state.startedAt === null || state.finishing || state.failed) return;
    const length = this.audioLength(base64);
    if (!length) return;
    const arrival = this.elapsed(state); const start = Math.max(arrival, state.outputEnd);
    state.outputEnd = start + length; this.capture(id, state, 1, base64, start, arrival, length);
  }
  clear(id: string): void {
    const state = this.workers.get(id);
    if (!state || state.finishing || state.startedAt === null) return;
    const at = this.elapsed(state); state.outputEnd = at;
    state.worker.postMessage({ type: "clear", at });
  }
  private audioLength(base64: string): number {
    // No decoding on the bridge thread; malformed or overlarge packets are not recorded.
    if (!base64 || base64.length > 85336 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return 0;
    return base64.length / 4 * 3 - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
  }
  private capture(id: string, state: WorkerState, channel: number, base64: string, start: number, arrival: number, length: number): void {
    const size = base64.length + 64;
    if (start + length > MAX_SAMPLES || state.pendingBytes + size > (this.options.maxQueuedBytes ?? 1024 * 1024)) {
      this.failCapture(id, state, "Yerel kayıt tampon sınırına ulaştı; canlı görüşme sürüyor. Kayıt kısmi olabilir.");
      return;
    }
    state.pendingBytes += size;
    try { state.worker.postMessage({ type: "audio", channel, base64, start, arrival, size }); }
    catch { this.failCapture(id, state, "Yerel ses kaydı işlenemedi; canlı görüşme sürüyor."); }
  }
  private failCapture(id: string, state: WorkerState, message: string): void {
    state.failed = true;
    const record = this.require(id); record.partial = true; record.error = message; record.updatedAt = this.now();
    void this.finish(id, true).catch(() => undefined);
  }
  private launch(id: string, recover: boolean): WorkerState {
    const worker = new Worker(new URL("./local-recording-worker.mjs", import.meta.url), { workerData: { directory: this.folder(id), recover, ffmpegPath: this.options.ffmpegPath } });
    let readyResolve!: () => void; let readyReject!: (reason: Error) => void; let finishResolve!: () => void;
    const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    void ready.catch(() => undefined);
    const finished = new Promise<void>((resolve) => { finishResolve = resolve; });
    const state: WorkerState = { worker, ready, finished, resolveFinish: finishResolve, pendingBytes: 0, startedAt: null, inputOffset: null, outputEnd: 0, finishing: recover, failed: false, readyTimer: null, finishTimer: null };
    this.workers.set(id, state);
    state.readyTimer = setTimeout(() => { readyReject(new Error("Recording worker unavailable")); this.workerFailed(id, state); }, 4000);
    if (recover) this.armFinishDeadline(id, state);
    worker.on("message", (message) => {
      if (this.workers.get(id) !== state) return;
      if (message.type === "ready") { if (state.readyTimer) clearTimeout(state.readyTimer); state.readyTimer = null; readyResolve(); }
      else if (message.type === "ack") state.pendingBytes = Math.max(0, state.pendingBytes - message.size);
      else if (message.type === "failure") {
        readyReject(new Error("Recording worker failed"));
        if (!state.finishing) this.failCapture(id, state, "Yerel dosya yazılamadı; canlı görüşme sürüyor. Kayıt kısmi olabilir.");
      } else if (message.type === "finished") {
        void (async () => {
          const record = this.require(id);
          record.status = message.absent ? "absent" : "completed"; record.stopped = true;
          record.format = message.absent ? null : message.format;
          record.durationSeconds = message.absent ? null : message.durationSeconds;
          record.partial = record.partial === true || message.partial === true; record.updatedAt = this.now();
          if (!message.absent && message.format === "wav") record.warning = "MP3 dönüştürücü çalışmadı veya FFmpeg bulunamadı. WAV kaydı korunuyor. " + warningPlayback;
          else record.warning = (record.partial ? "Kısmi kayıt: görüşmenin tamamı bulunmayabilir. " : "") + warningPlayback;
          await this.persist(id);
        })().catch(() => { const record = this.require(id); record.status = "error"; record.error = "Ses dosyası bilgileri kaydedilemedi."; })
          .finally(() => { this.clearDeadlines(state); state.resolveFinish(); this.workers.delete(id); void worker.terminate(); });
      } else if (message.type === "finish-error") this.workerFailed(id, state);
    });
    worker.once("error", () => { readyReject(new Error("Recording worker failed")); this.workerFailed(id, state); });
    worker.once("exit", (code) => { if (code !== 0 && this.workers.get(id) === state) { readyReject(new Error("Recording worker stopped")); this.workerFailed(id, state); } });
    return state;
  }
  private clearDeadlines(state: WorkerState): void {
    if (state.readyTimer) clearTimeout(state.readyTimer);
    if (state.finishTimer) clearTimeout(state.finishTimer);
    state.readyTimer = null; state.finishTimer = null;
  }
  private armFinishDeadline(id: string, state: WorkerState): void {
    state.finishTimer = setTimeout(() => this.workerFailed(id, state), 18_000);
  }
  private workerFailed(id: string, state: WorkerState): void {
    if (this.workers.get(id) !== state) return;
    this.clearDeadlines(state); this.workers.delete(id);
    state.failed = true; state.finishing = true;
    const record = this.require(id); record.status = "error"; record.partial = true; record.stopped = true;
    record.error = "Yerel ses kaydı tamamlanamadı. Kurtarılabilir dosyalar korunuyor."; record.updatedAt = this.now();
    // Resolve bounded shutdown even if metadata I/O is unavailable; the journal remains recoverable.
    void this.persist(id).catch(() => undefined); state.resolveFinish(); void state.worker.terminate();
  }
  private async finish(id: string, partial = false): Promise<void> {
    const record = this.require(id); const state = this.workers.get(id);
    if (!state) return;
    if (!state.finishing) {
      this.armFinishDeadline(id, state);
      state.finishing = true; record.stopped = true; record.status = "processing";
      record.partial = record.partial === true || partial; record.updatedAt = this.now();
      void this.persist(id).catch(() => undefined);
      try { state.worker.postMessage({ type: "finish", cutoff: this.elapsed(state) }); }
      catch { this.workerFailed(id, state); }
    }
    await state.finished;
  }
  markEnded(id: string, _answered: boolean, partial = false): void { void this.finish(id, partial).catch(() => undefined); }
  async stop(id: string): Promise<PhoneRecording> { this.require(id); await this.finish(id); return this.get(id)!; }
  private mutate<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.mutations.get(id) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    this.mutations.set(id, current);
    void current.finally(() => { if (this.mutations.get(id) === current) this.mutations.delete(id); }).catch(() => undefined);
    return current;
  }
  async refresh(id: string): Promise<PhoneRecording> { return this.mutate(id, () => this.refreshNow(id)); }
  private async refreshNow(id: string): Promise<PhoneRecording> {
    await this.initialize(); const record = this.require(id);
    if (record.status === "completed") {
      try {
        await this.safeDirectory(this.directory); await this.safeDirectory(this.folder(id));
        if (!record.format || !await this.safeFile(join(this.folder(id), `audio.${record.format}`), true)) throw new Error("Missing file");
      } catch { record.status = "error"; record.error = "Ses dosyası bulunamadı veya güvenli biçimde okunamıyor."; record.updatedAt = this.now(); await this.persist(id).catch(() => undefined); }
    }
    return this.get(id)!;
  }
  async media(id: string, channels: 1 | 2 = 2, format?: "wav" | "mp3"): Promise<{ bytes: Uint8Array; contentType: "audio/mpeg" | "audio/wav"; format: "wav" | "mp3" }> {
    await this.initialize(); const record = this.require(id);
    if (channels !== 1 && channels !== 2) throw issue("RECORDING_INVALID_CHANNELS", "Ses kanalı seçimi geçersiz.", 400);
    // Local files keep both speakers; channels=1 remains a legacy Twilio compatibility input.
    if (record.status !== "completed") throw issue("RECORDING_NOT_READY", "Ses kaydı henüz dinlemeye hazır değil.", 409);
    if (format === "mp3" && record.format === "wav") throw issue("RECORDING_MP3_UNAVAILABLE", "MP3 oluşturulamadı; WAV kaydı kullanılabilir.", 409);
    const selected = format ?? record.format;
    if (selected !== "wav" && selected !== "mp3") throw issue("RECORDING_NOT_FOUND", "Ses dosyası bulunamadı.", 404);
    try {
      await this.safeDirectory(this.directory); await this.safeDirectory(this.folder(id));
      const path = join(this.folder(id), `audio.${selected}`); await this.safeFile(path);
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await file.stat(); if (stat.size > MAX_MEDIA_BYTES || !stat.size) throw new Error("Invalid audio file");
        return { bytes: await file.readFile(), contentType: selected === "mp3" ? "audio/mpeg" : "audio/wav", format: selected };
      } finally { await file.close(); }
    } catch { throw issue("RECORDING_MEDIA_UNAVAILABLE", "Ses dosyası bulunamadı veya güvenli biçimde okunamıyor.", 404); }
  }
  async delete(id: string): Promise<PhoneRecording> { return this.mutate(id, () => this.deleteNow(id)); }
  private async deleteNow(id: string): Promise<PhoneRecording> {
    await this.initialize(); const record = this.require(id);
    await this.finish(id);
    if (record.status === "deleted") return this.get(id)!;
    try {
      await this.safeDirectory(this.directory); await this.safeDirectory(this.folder(id));
      // Never remove arbitrary directory contents or a downloaded copy elsewhere.
      for (const name of ownedFiles) { const path = join(this.folder(id), name); if (await this.safeFile(path, true)) await unlink(path); }
      record.status = "deleted"; record.stopped = true; record.format = null; record.error = null; record.updatedAt = this.now();
      await this.persist(id); return this.get(id)!;
    } catch {
      record.status = "error"; record.error = "Yerel ses dosyaları silinemedi. Silme işlemi doğrulanamadı.";
      await this.persist(id).catch(() => undefined);
      throw issue("RECORDING_DELETE_FAILED", "Yerel ses dosyaları silinemedi. Silme işlemi doğrulanamadı.");
    }
  }
  async openFolder(id: string): Promise<void> {
    this.require(id);
    try {
      if (process.platform !== "darwin") throw new Error("Unsupported platform");
      await this.safeDirectory(this.directory); await this.safeDirectory(this.folder(id));
      await new Promise<void>((resolve, reject) => {
        const child = spawn("/usr/bin/open", [this.folder(id)], { shell: false, stdio: "ignore" });
        child.once("error", reject); child.once("exit", (code) => code === 0 ? resolve() : reject(new Error("Unable to open folder")));
      });
    } catch { throw issue("RECORDING_FOLDER_UNAVAILABLE", "Kayıt klasörü Mac üzerinde açılamadı."); }
  }
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    await Promise.allSettled([...this.workers.keys()].map((id) => this.finish(id, true)));
    if (this.recovering) await this.recovering;
    await Promise.allSettled([...this.writes.values()]);
  }
}
