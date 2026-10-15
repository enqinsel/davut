import { RequestError } from "../server/http";
import type { PhoneServerConfig } from "./config";
import type { PhoneRecording } from "./recording-types";
import { PhoneRecordingService } from "./recording-service";
import { createFileRecordingStore } from "./recording-store";
import { LocalRecordingService } from "./local-recording-service";

export interface RecordingMedia {
  bytes: Uint8Array;
  contentType: "audio/mpeg" | "audio/wav";
  format?: "mp3" | "wav";
}
export interface RecordingCaptureService {
  reserve(id: string): PhoneRecording | Promise<PhoneRecording>;
  get(id: string): PhoneRecording | null;
  bindCall(id: string, callSid: string): void;
  markEnded(id: string, answered: boolean, partial?: boolean): void;
  start?(id: string): void;
  input?(id: string, base64: string, timestampMs: number | null): void;
  output?(id: string, base64: string): void;
  clear?(id: string): void;
}
export interface RecordingServiceBoundary extends RecordingCaptureService {
  list(): PhoneRecording[];
  callback(id: string, params: Record<string, string>): Promise<void>;
  refresh(id: string): Promise<PhoneRecording>;
  stop(id: string): Promise<PhoneRecording>;
  delete(id: string): Promise<PhoneRecording>;
  media(id: string, channels: 1 | 2, format?: "wav" | "mp3"): Promise<RecordingMedia>;
  openFolder?(id: string): Promise<void>;
  shutdown?(): Promise<void>;
}

/** New recordings are local only; legacy Twilio references remain opt-in to read/delete. */
export class RecordingLibraryService implements RecordingServiceBoundary {
  constructor(private readonly legacy: PhoneRecordingService, private readonly local: LocalRecordingService, private readonly localAvailable = true) {}
  private assertLocalAvailable() {
    if (!this.localAvailable) throw new RequestError(503, "RECORDING_STORE_UNAVAILABLE", "Yerel kayıt dizini okunamadı. Kayıtsız telefon görüşmesi kullanılabilir; kayıt klasörünün izinlerini ve dosyalarını kontrol edin.");
  }
  async reserve(id: string): Promise<PhoneRecording> {
    this.assertLocalAvailable();
    if (this.legacy.get(id)) throw new RequestError(409, "RECORDING_ID_CONFLICT", "Bu görüşme kimliği zaten kullanılmış. Yeni bir görüşme başlatın.");
    return this.local.reserve(id);
  }
  get(id: string) { return (this.localAvailable ? this.local.get(id) : null) ?? this.legacy.get(id); }
  list() {
    this.assertLocalAvailable();
    const legacy = this.legacy.list();
    const local = this.local.list();
    if (local.some((item) => legacy.some((old) => old.sessionId === item.sessionId))) throw new RequestError(409, "RECORDING_ID_CONFLICT", "Ses kaydı kimlikleri çakışıyor. Otomatik eşleştirme yapılmadı.");
    return [...local, ...legacy];
  }
  private service(id: string) {
    if (this.localAvailable && this.local.get(id)) return this.local;
    if (this.legacy.get(id)) return this.legacy;
    throw new RequestError(404, "RECORDING_NOT_FOUND", "Bu görüşmenin ses kaydı bulunamadı.");
  }
  bindCall(id: string, sid: string) { this.service(id).bindCall(id, sid); }
  start(id: string) { this.assertLocalAvailable(); this.local.start(id); }
  input(id: string, payload: string, timestamp: number | null) { this.assertLocalAvailable(); this.local.input(id, payload, timestamp); }
  output(id: string, payload: string) { this.assertLocalAvailable(); this.local.output(id, payload); }
  clear(id: string) { this.assertLocalAvailable(); this.local.clear(id); }
  markEnded(id: string, answered: boolean, partial = false) {
    if (this.localAvailable && this.local.get(id)) this.local.markEnded(id, answered, partial);
    else this.legacy.markEnded(id, answered);
  }
  async callback(id: string, params: Record<string, string>) {
    if (this.local.get(id)) throw new RequestError(403, "RECORDING_CALLBACK_MISMATCH", "Yerel ses kaydı Twilio kayıt bildirimiyle değiştirilemez.");
    await this.legacy.callback(id, params);
  }
  refresh(id: string) { return this.service(id).refresh(id); }
  stop(id: string) { return this.service(id).stop(id); }
  delete(id: string) { return this.service(id).delete(id); }
  async media(id: string, channels: 1 | 2, format?: "wav" | "mp3"): Promise<RecordingMedia> {
    const service = this.service(id);
    if (service === this.local) return this.local.media(id, channels, format);
    if (format === "wav") throw new RequestError(409, "RECORDING_FORMAT_UNAVAILABLE", "Eski Twilio kaydı yalnız MP3 olarak sunulabilir.");
    return this.legacy.media(id, channels);
  }
  async openFolder(id: string): Promise<void> {
    this.assertLocalAvailable();
    if (!this.local.get(id)) throw new RequestError(409, "RECORDING_NOT_LOCAL", "Bu kayıt Mac’te değil, Twilio’da saklanıyor.");
    await this.local.openFolder(id);
  }
  async shutdown(): Promise<void> { await this.local.shutdown(); }
}

export async function createRecordingLibrary(config: PhoneServerConfig): Promise<RecordingLibraryService> {
  const legacy = new PhoneRecordingService(config, { store: createFileRecordingStore(process.cwd()) });
  const local = new LocalRecordingService();
  let available = true;
  try { await local.initialize(); } catch { available = false; }
  // Optional audio storage must not disable otherwise healthy non-recorded phone calls.
  return new RecordingLibraryService(legacy, local, available);
}
