import { randomUUID } from "node:crypto";
import { buildSessionConfig } from "../server/live-session";
import { validateSessionSettings, isRecord } from "../validation";
import { liveServiceErrorMessage } from "../live/error-messages";
import {
  acknowledgementKind, closedReasonMessage, createInitialState, operatorCommandContent,
  parseLiveEvent, transcriptFragment, usageSeconds, validateOperatorCommandContent,
} from "../live/protocol";
import type { CommandKind, LiveSessionState, OperatorCommand } from "../live/types";
import type { PhoneServerConfig } from "./config";
import type { PhoneStartRequest } from "./types";
import { PHONE_LIMIT_MINUTES } from "./types";
import { PhoneDiagnostics } from "./diagnostics";
import type { RecordingCaptureService } from "./recording-library";
import {
  callTwiml, createPhoneProvider, openLiveSocket,
  type PhoneProvider, type PhoneSocket,
} from "./provider";

const OPEN = 1;
const CALL_SID = /^CA[a-f0-9]{32}$/i;
const STREAM_SID = /^MZ[a-f0-9]{32}$/i;
const TERMINAL = new Set(["completed", "busy", "failed", "no-answer", "canceled"]);
const MAX_BUFFER = 256_000;
const PHONE_OPENING = "Telefon yanıtlandı; karşı tarafın ilk sözünü beklemeden konuşmayı sen başlat. Başlangıç görevindeki üslupla, kişi adı ve hitabıyla samimi bir selam ver, adını söyle. Görevin mizahını ilk cümleden uygula, tek kısa geçiş veya soruyla sohbeti aç; sonra dinle. Oturumdaki açılış kurallarını izle. Açılışı yineleme.";
const NO_TOOLS = "Bu telefon görüşmesinde web araştırması veya harici işlem araçları bağlı değil. İstenen işlem yapılmadı; yalnızca konuşarak yardımcı olabilirim.";

export class PhoneManagerError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
export interface PhoneManagerDependencies {
  recordings?: RecordingCaptureService;
  provider?: PhoneProvider;
  openLive?: (apiKey: string) => PhoneSocket;
  now?: () => number;
  id?: () => string;
  /** Opt-in numeric telemetry only; never changes voice/model/turn handling. */
  diagnostics?: boolean;
  monotonicNow?: () => number;
  /** Injectable only in tests, never read from environment or client requests. */
  timers?: { answerLimitMs?: number; closeTimeoutMs?: number; startupTimeoutMs?: number; greetingTimeoutMs?: number; retentionMs?: number };
}
type Timer = ReturnType<typeof setTimeout>;
interface ActiveCall {
  state: LiveSessionState;
  settings: PhoneStartRequest;
  requestId: string;
  callSid: string | null;
  streamSid: string | null;
  media: PhoneSocket | null;
  live: PhoneSocket | null;
  sessionRequested: boolean;
  sessionReady: boolean;
  liveDone: boolean;
  callDone: boolean;
  ending: boolean;
  closeExpired: boolean;
  createPending: boolean;
  uncertainCreate: boolean;
  stopPromise: Promise<void> | null;
  inputQueue: { payload: string; receivedAt: number | null }[];
  inputBytes: number;
  diagnostics: PhoneDiagnostics | null;
  lastSnapshotAt: number | null;
  pendingTranscriptFirstAt: number | null;
  pendingTranscriptLastAt: number | null;
  operatorCommandSentAt: Map<string, number>;
  lastInputSentAt: number | null;
  seen: Set<string>;
  delegations: Set<string>;
  sequence: number;
  timers: Partial<Record<"dial" | "answer" | "startup" | "greeting" | "close" | "retention", Timer>>;
}

/** One server-owned telephone session. Optional capture never gates the live audio path. */
export class PhoneManager {
  private current: ActiveCall | null = null;
  private preparingRecording = false;
  // Tombstones are deliberately retained for this process: an old request cannot redial after archive.
  private readonly starts = new Map<string, string>();
  private readonly archived = new Set<string>();
  private readonly provider: PhoneProvider;
  private readonly recordings?: RecordingCaptureService;
  private readonly openLive: (apiKey: string) => PhoneSocket;
  private readonly now: () => number;
  private readonly id: () => string;
  private readonly diagnosticsEnabled: boolean;
  private readonly monotonicNow: () => number;
  private lastDiagnostics: PhoneDiagnostics | null = null;
  private readonly timings: Required<NonNullable<PhoneManagerDependencies["timers"]>>;
  constructor(private readonly config: PhoneServerConfig, deps: PhoneManagerDependencies = {}) {
    this.recordings = deps.recordings;
    this.provider = deps.provider ?? createPhoneProvider(config);
    this.openLive = deps.openLive ?? openLiveSocket;
    this.now = deps.now ?? Date.now;
    this.id = deps.id ?? randomUUID;
    this.diagnosticsEnabled = deps.diagnostics === true;
    this.monotonicNow = deps.monotonicNow ?? (() => performance.now());
    this.timings = {
      answerLimitMs: deps.timers?.answerLimitMs ?? PHONE_LIMIT_MINUTES * 60_000,
      closeTimeoutMs: deps.timers?.closeTimeoutMs ?? 15_000,
      startupTimeoutMs: deps.timers?.startupTimeoutMs ?? 20_000,
      greetingTimeoutMs: deps.timers?.greetingTimeoutMs ?? 20_000,
      retentionMs: deps.timers?.retentionMs ?? 60 * 60_000,
    };
  }
  getSnapshot(): LiveSessionState | null {
    const call = this.current;
    if (!call) return null;
    const sampledAt = call.diagnostics ? this.monotonicNow() : null;
    this.updateCost(call);
    if (call.settings.recordAudio) {
      const recording = this.recordings?.get(call.state.localSessionId!);
      if (recording) call.state.phone!.recording = recording;
    }
    const snapshot = structuredClone(call.state);
    if (sampledAt !== null) {
      call.diagnostics!.observe("snapshotBuildMs", this.monotonicNow() - sampledAt);
      if (call.lastSnapshotAt !== null) call.diagnostics!.observe("snapshotIntervalMs", sampledAt - call.lastSnapshotAt);
      if (call.pendingTranscriptFirstAt !== null) call.diagnostics!.observe("oldestTranscriptAgeAtSnapshotMs", sampledAt - call.pendingTranscriptFirstAt);
      if (call.pendingTranscriptLastAt !== null) call.diagnostics!.observe("newestTranscriptAgeAtSnapshotMs", sampledAt - call.pendingTranscriptLastAt);
      call.lastSnapshotAt = sampledAt;
      call.pendingTranscriptFirstAt = call.pendingTranscriptLastAt = null;
    }
    return snapshot;
  }
  /** Private Unix-socket endpoint only. No session IDs, contents or config. */
  getDiagnostics() {
    return { enabled: this.diagnosticsEnabled, report: this.lastDiagnostics?.snapshot() ?? null };
  }
  hasSession(sessionId: string): boolean {
    return this.current?.state.localSessionId === sessionId && !this.current.callDone && !this.current.ending;
  }
  private requireSession(sessionId: string): ActiveCall {
    if (!this.current || this.current.state.localSessionId !== sessionId) throw new PhoneManagerError(404, "PHONE_SESSION_MISSING", "Telefon oturumu bulunamadı. Paneli yenileyin.");
    return this.current;
  }
  async start(request: PhoneStartRequest): Promise<LiveSessionState> {
    if ((request.recordAudio !== undefined && typeof request.recordAudio !== "boolean") ||
      (request.recordingConsent !== undefined && typeof request.recordingConsent !== "boolean") ||
      (request.participantInformed !== undefined && typeof request.participantInformed !== "boolean") ||
      (request.recordAudio === true && (request.recordingConsent !== true || request.participantInformed !== true))) {
      throw new PhoneManagerError(400, "RECORDING_CONSENT_REQUIRED", "Ses kaydı için önceden alınmış kayıt iznini doğrulayın.");
    }
    if (request.recordAudio && !this.recordings) throw new PhoneManagerError(503, "RECORDING_UNAVAILABLE", "Ses kaydı hizmeti hazır değil. Telefon sunucusunu güncelleyin.");
    const settings = validateSessionSettings({ ...request, limitMinutes: PHONE_LIMIT_MINUTES });
    if (!settings.ok || request.confirmed !== true || !/^[\w-]{8,128}$/.test(request.requestId ?? "") || !/^\+905\d{9}$/.test(request.phone ?? "")) {
      throw new PhoneManagerError(400, "PHONE_INVALID_REQUEST", "Arama için ad, görev, geçerli +90 cep telefonu ve açık arama onayı gerekir.");
    }
    if (!this.config.allowedNumbers.includes(request.phone)) throw new PhoneManagerError(403, "PHONE_NOT_ALLOWED", "Bu numara izin verilen test numaraları arasında değil.");
    if (this.config.missing.length) throw new PhoneManagerError(503, "PHONE_NOT_CONFIGURED", "Telefon sunucusu yapılandırması eksik. Ayarları tamamlayıp yeniden başlatın.");
    const prior = this.starts.get(request.requestId);
    if (prior) {
      if (this.current?.state.localSessionId === prior) return this.getSnapshot()!;
      throw new PhoneManagerError(409, "PHONE_REQUEST_ALREADY_USED", "Bu arama isteği daha önce işlendi. Otomatik tekrar arama yapılmadı.");
    }
    if (this.current || this.preparingRecording) throw new PhoneManagerError(409, "PHONE_SESSION_EXISTS", "Mevcut telefon görüşmesini sonlandırıp arşivlemeden yeni bir arama başlatamazsınız.");
    if (this.starts.size >= 1000) throw new PhoneManagerError(503, "PHONE_RESTART_REQUIRED", "Telefon sunucusunun yeniden başlatılması gerekiyor.");
    const localSessionId = this.id();
    let recording;
    if (request.recordAudio) {
      this.preparingRecording = true;
      try { recording = await this.recordings!.reserve(localSessionId); }
      finally { this.preparingRecording = false; }
    }
    const diagnostics = this.diagnosticsEnabled ? new PhoneDiagnostics(this.monotonicNow) : null;
    diagnostics?.point("callRequested");
    this.lastDiagnostics = diagnostics;
    const call: ActiveCall = {
      state: {
        ...createInitialState(), localSessionId, sessionType: "phone", participantName: settings.value.name,
        voice: settings.value.voice, limitMinutes: PHONE_LIMIT_MINUTES, status: "connecting", message: "Aranıyor…",
        phone: {
          ...(recording ? { recording } : {}),
          phase: "dialing", requestedAt: this.now(), answeredAt: null, twilioDurationSeconds: null,
          twilioUsageConfirmed: false, twilioEstimatedCostUsd: null,
          twilioVoicePricePerMinuteUsd: this.config.twilioVoicePricePerMinuteUsd,
          twilioMediaPricePerMinuteUsd: this.config.twilioMediaPricePerMinuteUsd,
          openAiPricePerMinuteUsd: this.config.openAiPricePerMinuteUsd,
        },
      },
      settings: { ...settings.value, phone: request.phone, confirmed: true, requestId: request.requestId,
        recordAudio: request.recordAudio === true, recordingConsent: request.recordingConsent === true,
        participantInformed: request.participantInformed === true },
      requestId: request.requestId, callSid: null, streamSid: null, media: null, live: null,
      sessionRequested: false, sessionReady: false, liveDone: true, callDone: false, ending: false,
      closeExpired: false, createPending: true, uncertainCreate: false, stopPromise: null,
      inputQueue: [], inputBytes: 0, seen: new Set(), delegations: new Set(), sequence: -1, timers: {},
      diagnostics, lastSnapshotAt: null, pendingTranscriptFirstAt: null, pendingTranscriptLastAt: null,
      operatorCommandSentAt: new Map(), lastInputSentAt: null,
    };
    this.current = call;
    this.starts.set(request.requestId, localSessionId);
    // The ringing deadline is separate from the answered-call limit.
    this.timer(call, "dial", 60_000, () => this.fail(call, "Telefon bağlantısı zamanında kurulamadı. Arama sonlandırılıyor.", "dial_timeout"));
    try {
      const result = await this.provider.create({
        from: this.config.fromNumber!, to: request.phone,
        twiml: callTwiml(this.config.publicBaseUrl!, localSessionId),
        timeLimit: PHONE_LIMIT_MINUTES * 60, timeout: 30,
        statusCallback: `${this.config.publicBaseUrl}/twilio/status/${localSessionId}`,
        statusCallbackMethod: "POST", statusCallbackEvent: ["initiated", "ringing", "answered", "completed"],
      });
      call.createPending = false;
      if (!CALL_SID.test(result.sid) || (call.callSid && call.callSid !== result.sid)) {
        this.fail(call, "Twilio arama kimliği doğrulanamadı. Yeni arama engellendi; Twilio konsolundan aramayı kontrol edin.", "call_identity_error");
      } else {
        call.callSid = result.sid;
        if (call.settings.recordAudio) this.recordings!.bindCall(localSessionId, result.sid);
        call.uncertainCreate = false;
        if (TERMINAL.has(result.status)) this.twilioEnded(call, result.status, result.duration);
        else if (call.ending) await this.endProvider(call);
      }
    } catch (error) {
      call.createPending = false;
      const status = isRecord(error) && typeof error.status === "number" ? error.status : null;
      if (!call.callSid && status !== null && status >= 400 && status < 500 && status !== 408) {
        call.callDone = true;
        if (call.settings.recordAudio) this.markRecordingEnded(call, false);
        this.fail(call, "Twilio aramayı kabul etmedi. Kimlik bilgilerini, Türkiye arama iznini ve telefon numarasını kontrol edin.", "dial_rejected");
      } else {
        call.uncertainCreate = !call.callSid;
        this.fail(call, "Aramanın Twilio’da başlayıp başlamadığı doğrulanamadı. Otomatik tekrar arama yapılmadı; Twilio konsolundan kontrol edin.", "dial_unconfirmed");
      }
    }
    return this.getSnapshot()!;
  }
  statusWebhook(sessionId: string, params: Record<string, string>): void {
    const call = this.current;
    if (!call || call.state.localSessionId !== sessionId || ["ended", "error"].includes(call.state.status)) return;
    if (params.AccountSid !== this.config.accountSid || params.To !== call.settings.phone || params.From !== this.config.fromNumber || !CALL_SID.test(params.CallSid ?? "")) return;
    if (call.callSid && call.callSid !== params.CallSid) return;
    call.callSid = params.CallSid;
    if (call.settings.recordAudio) {
      try { this.recordings!.bindCall(sessionId, params.CallSid); }
      catch { this.fail(call, "Ses kaydı görüşmeyle güvenli biçimde eşleştirilemedi. Arama sonlandırılıyor.", "recording_identity_error"); }
    }
    call.uncertainCreate = false;
    const status = params.CallStatus;
    if (TERMINAL.has(status)) { this.twilioEnded(call, status, params.CallDuration); return; }
    if (call.callDone) return;
    const sequence = /^\d+$/.test(params.SequenceNumber ?? "") ? Number(params.SequenceNumber) : null;
    if (sequence !== null && sequence <= call.sequence) return;
    if (sequence !== null) call.sequence = sequence;
    if (status === "in-progress") this.answered(call);
    if (call.ending) { void this.endProvider(call); return; }
    if (status === "ringing" && call.state.phone!.answeredAt === null) {
      call.state.phone!.phase = "ringing"; call.state.message = "Telefon çalıyor…";
    }
  }
  attachMedia(sessionId: string, socket: PhoneSocket): void {
    const call = this.current;
    if (!call || call.state.localSessionId !== sessionId || call.media || call.ending || call.callDone) { socket.close(1008, "Session unavailable"); return; }
    call.media = socket;
    this.timer(call, "startup", this.timings.startupTimeoutMs, () => this.fail(call, "Telefon ses bağlantısı zamanında hazır olmadı.", "media_timeout"));
    socket.on("message", (data) => {
      if (this.current !== call || call.ending || call.callDone) return;
      let event: unknown;
      try { event = JSON.parse(String(data)); } catch { this.fail(call, "Telefon ses sunucusundan geçersiz veri alındı.", "invalid_media"); return; }
      if (!isRecord(event)) return;
      // sequenceNumber belongs to the whole Twilio stream, including marks/DTMF.
      if (event.event !== "start" && call.streamSid && event.streamSid === call.streamSid) call.diagnostics?.sequence(numericMediaField(event.sequenceNumber));
      if (event.event === "start") {
        const start = event.start;
        if (!isRecord(start) || start.accountSid !== this.config.accountSid || !CALL_SID.test(String(start.callSid)) ||
          (call.callSid && start.callSid !== call.callSid) || !STREAM_SID.test(String(start.streamSid)) ||
          event.streamSid !== start.streamSid || !isRecord(start.mediaFormat) || start.mediaFormat.encoding !== "audio/x-mulaw" ||
          start.mediaFormat.sampleRate !== 8000 || start.mediaFormat.channels !== 1 || !Array.isArray(start.tracks) || !start.tracks.includes("inbound")) {
          this.fail(call, "Telefon ses akışının kimliği veya 8 kHz mu-law biçimi doğrulanamadı.", "invalid_media_identity"); return;
        }
        if (call.streamSid) { if (call.streamSid !== start.streamSid) this.fail(call, "Beklenmeyen ikinci telefon ses akışı reddedildi.", "duplicate_stream"); return; }
        call.callSid = start.callSid as string; call.streamSid = start.streamSid as string; call.uncertainCreate = false;
        if (call.settings.recordAudio) {
          try { this.recordings!.bindCall(sessionId, call.callSid); }
          catch { this.fail(call, "Ses kaydı görüşmeyle güvenli biçimde eşleştirilemedi. Arama sonlandırılıyor.", "recording_identity_error"); return; }
        }
        call.diagnostics?.sequence(numericMediaField(event.sequenceNumber));
        call.diagnostics?.point("twilioStart");
        this.answered(call);
        this.capture(call, () => this.recordings?.start?.(sessionId));
        this.connectLive(call);
      } else if (event.event === "media") {
        call.diagnostics?.increment("inputMediaEvents");
        if (!call.streamSid || event.streamSid !== call.streamSid || !isRecord(event.media) || event.media.track !== "inbound") { call.diagnostics?.increment("inputIgnoredFrames"); return; }
        const payload = event.media.payload;
        if (!validAudio(payload)) { call.diagnostics?.increment("inputInvalidFrames"); this.fail(call, "Telefon ses verisi geçersiz veya çok büyük.", "invalid_audio"); return; }
        // Capture once at receipt, before the Live startup queue; timestamps are Twilio's stream timeline.
        this.capture(call, () => this.recordings?.input?.(sessionId, payload, numericMediaField(event.media && isRecord(event.media) ? event.media.timestamp : undefined)));
        const receivedAt = call.diagnostics ? this.monotonicNow() : null;
        call.diagnostics?.inbound(numericMediaField(event.media.timestamp), numericMediaField(event.media.chunk), mulawDurationMs(payload) * 8);
        if (call.sessionReady) this.forwardInput(call, payload, receivedAt, false);
        else {
          call.inputQueue.push({ payload, receivedAt }); call.inputBytes += payload.length;
          call.diagnostics?.increment("inputQueuedFrames");
          // Upper bound from base64 length; padding can overestimate slightly.
          call.diagnostics?.observe("preSessionQueueAudioMs", call.inputBytes * 0.75 / 8);
          if (call.inputBytes > MAX_BUFFER) this.fail(call, "Ses bağlantısı gecikti; biriken ses sınırı aşıldı. Arama sonlandırılıyor.", "audio_backpressure");
        }
      } else if (event.event === "mark" && event.streamSid === call.streamSid && isRecord(event.mark) && typeof event.mark.name === "string") {
        call.diagnostics?.acceptMark(event.mark.name);
      } else if (event.event === "stop" && event.streamSid === call.streamSid) {
        // Stream stop alone is not proof that the telephone call ended.
        void this.beginEnd(call, "Telefon ses akışı sona erdi; görüşme kapatılıyor.", "stream_stopped");
      }
    });
    socket.on("close", () => { if (!call.ending && !call.callDone) this.fail(call, "Telefon ses bağlantısı kesildi. Arama sonlandırılıyor.", "media_disconnected"); });
    socket.on("error", () => { if (!call.ending) this.fail(call, "Telefon ses bağlantısında hata oluştu.", "media_error"); });
  }
  private answered(call: ActiveCall): void {
    if (call.state.phone!.answeredAt !== null) return;
    const now = this.now();
    call.diagnostics?.point("twilioAnswered");
    call.state.phone!.answeredAt = now; call.state.startedAt = now;
    // A late answered callback can race a cancellation. Retain the fact so a
    // manual hangup retry completes the answered call instead of canceling it.
    if (call.ending) return;
    call.state.phone!.phase = "connected"; call.state.message = "Telefon cevaplandı; Davut’un ses bağlantısı hazırlanıyor…";
    this.clearTimer(call, "dial");
    if (!call.timers.startup && !call.sessionReady) this.timer(call, "startup", this.timings.startupTimeoutMs, () => this.fail(call, "Telefon cevaplandı ancak ses köprüsü zamanında bağlanmadı. Arama sonlandırılıyor.", "media_timeout"));
    this.timer(call, "answer", this.timings.answerLimitMs, () => { void this.beginEnd(call, "İki dakikalık telefon görüşmesi sınırına ulaşıldı.", "time_limit"); });
  }
  private connectLive(call: ActiveCall): void {
    if (call.live || call.ending) return;
    call.liveDone = false;
    try {
      call.diagnostics?.point("liveConnectRequested");
      const socket = this.openLive(this.config.openAiKey!);
      call.live = socket;
      socket.on("open", () => {
        if (call.ending || call.sessionRequested) return;
        call.diagnostics?.point("liveSocketOpen");
        call.sessionRequested = true;
        const config = buildSessionConfig(call.settings, "phone", { recordAudio: call.settings.recordAudio, participantInformed: call.settings.participantInformed });
        this.sendLive(call, {
          type: "session.start", event_id: this.id(),
          session: { model: config.model, store: false, delegation: config.delegation, instructions: config.instructions, audio: { format: { type: "audio/pcmu", rate: 8000 }, output: config.audio.output } },
        });
        call.diagnostics?.point("sessionStartSent");
      });
      socket.on("message", (data) => this.onLiveEvent(call, data));
      socket.on("error", () => { if (!call.liveDone) this.fail(call, "OpenAI ses bağlantısı kurulamadı veya kesildi. Anahtar ve model erişimini kontrol edin.", "live_connection_error"); });
      socket.on("close", () => {
        if (call.liveDone) return;
        call.liveDone = true;
        if (!call.ending) this.fail(call, "OpenAI bağlantısı kapanış onayı alınmadan kesildi. Son kullanım doğrulanamadı.", "live_disconnected");
        else { call.state.error ??= "OpenAI kapanış onayı alınamadı; son kullanım doğrulanamadı."; this.maybeFinish(call); }
      });
    } catch { this.fail(call, "OpenAI ses bağlantısı başlatılamadı.", "live_connection_error"); }
  }
  private onLiveEvent(call: ActiveCall, data: unknown): void {
    if (this.current !== call || call.liveDone) return;
    const event = parseLiveEvent(String(data));
    if (!event) { this.fail(call, "OpenAI ses sunucusundan geçersiz veri alındı.", "invalid_live_event"); return; }
    if (typeof event.event_id === "string") { if (call.seen.has(event.event_id)) return; call.seen.add(event.event_id); }
    if (call.seen.size > 30_000) { this.fail(call, "Oturum olay sınırı aşıldı.", "event_limit"); return; }
    if (event.type === "session.started") {
      if (call.sessionReady || call.ending || !call.sessionRequested) return;
      if (!isRecord(event.session) || typeof event.session.id !== "string") { this.fail(call, "OpenAI oturum başlangıcı doğrulanamadı.", "invalid_session"); return; }
      call.sessionReady = true; call.state.sessionId = event.session.id;
      call.diagnostics?.point("sessionStarted");
      call.state.status = "live"; call.state.audioOutputReady = true;
      call.state.greetingStatus = "sent"; call.state.message = "Telefon bağlandı; Davut’un açılışı bekleniyor…";
      this.clearTimer(call, "startup");
      const queued = call.inputQueue;
      call.inputQueue = []; call.inputBytes = 0;
      for (let index = 0; index < queued.length; index++) {
        const { payload, receivedAt } = queued[index];
        if (!this.forwardInput(call, payload, receivedAt, true)) {
          this.recordDiscardedInput(call, queued.slice(index + 1));
          break;
        }
      }
      if (call.ending) return;
      this.append(call, this.id(), "instructions", PHONE_OPENING, "disclosure");
      this.timer(call, "greeting", this.timings.greetingTimeoutMs, () => {
        if (call.state.greetingStatus === "sent") this.fail(call, "Davut’un açılışı doğrulanamadı; sessiz aramayı sürdürmemek için görüşme sonlandırılıyor.", "greeting_timeout");
      });
      return;
    }
    if (event.type === "session.output_audio.delta") {
      if (!call.sessionReady || call.ending) return;
      const receivedAt = call.diagnostics ? this.monotonicNow() : null;
      if (!validAudio(event.delta)) { this.fail(call, "OpenAI ses verisi geçersiz veya çok büyük.", "invalid_audio"); return; }
      call.diagnostics?.point("firstOutputAudio");
      call.diagnostics?.increment("outputFrames");
      call.diagnostics?.observe("twilioSocketBufferedBytes", call.media?.bufferedAmount ?? 0);
      if (!call.media || call.media.readyState !== OPEN || call.media.bufferedAmount > MAX_BUFFER) { this.fail(call, "Telefon ses çıkışı yetişemiyor. Arama sonlandırılıyor.", "audio_backpressure"); return; }
      try {
        call.media.send(JSON.stringify({ event: "media", streamSid: call.streamSid, media: { payload: event.delta } }));
        // This is evidence of forwarding, not proof that Twilio played every queued sample.
        this.capture(call, () => this.recordings?.output?.(call.state.localSessionId!, event.delta as string));
        if (receivedAt !== null) {
          call.diagnostics!.observe("outputForwardMs", this.monotonicNow() - receivedAt);
          const duration = mulawDurationMs(event.delta);
          call.diagnostics!.observe("outputChunkAudioMs", duration);
          const mark = call.diagnostics!.markAfterAudio(duration);
          if (mark) {
            // Diagnostic marks do not gate audio. A failed probe must not stop a call.
            try { call.media.send(JSON.stringify({ event: "mark", streamSid: call.streamSid, mark: { name: mark } })); }
            catch { call.diagnostics!.cancelMark(mark); }
          }
        }
      }
      catch { this.fail(call, "Davut’un sesi telefona iletilemedi.", "media_send_error"); }
      return;
    }
    const seconds = usageSeconds(event);
    if (event.type === "session.usage.updated" && seconds !== null) call.state.usageSeconds = seconds;
    if (event.type === "session.closed") {
      call.liveDone = true; call.sessionReady = false;
      call.state.usageSeconds = seconds ?? call.state.usageSeconds; call.state.finalUsageConfirmed = seconds !== null;
      const message = closedReasonMessage(event.reason);
      if (event.reason === "connection_lost" || event.reason === "content") {
        call.state.error ??= message;
        call.state.endReason = event.reason;
      }
      if (!call.ending) void this.beginEnd(call, `${message} Telefon kapatılıyor.`, call.state.endReason ?? "live_closed");
      this.closeSocket(call.live); this.maybeFinish(call); return;
    }
    const fragment = transcriptFragment(event, this.id());
    if (!fragment && event.type === "session.input_transcript.delta") call.diagnostics?.increment("inputInvalidTranscriptEvents");
    if (!fragment && event.type === "session.output_transcript.delta") call.diagnostics?.increment("outputInvalidTranscriptEvents");
    if (fragment) {
      call.diagnostics?.transcript(fragment.speaker === "davut" ? "output" : "input", typeof event.end_ms === "number" ? event.end_ms : null);
      if (fragment.speaker === "interlocutor" && !fragment.text.trim()) call.diagnostics?.increment("inputEmptyTranscriptEvents");
      if (fragment.speaker === "davut" && !fragment.text.trim()) call.diagnostics?.increment("outputEmptyTranscriptEvents");
      if (call.diagnostics) {
        const receivedAt = this.monotonicNow();
        call.pendingTranscriptFirstAt ??= receivedAt;
        call.pendingTranscriptLastAt = receivedAt;
      }
      if (call.state.transcripts.reduce((sum, item) => sum + item.text.length, 0) + fragment.text.length > 500_000) { this.fail(call, "Transkript güvenli boyut sınırını aştı.", "transcript_limit"); return; }
      call.state.transcripts.push(fragment);
      if (fragment.speaker === "davut" && fragment.text.trim() && !call.ending) {
        call.state.greetingStatus = "output-observed"; call.state.greetingError = null;
        call.state.phone!.phase = "speaking"; call.state.message = "Görüşme sürüyor. Davut’un canlı metni alınıyor.";
        this.clearTimer(call, "greeting");
      }
      return;
    }
    const kind = acknowledgementKind(String(event.type));
    if (kind) {
      const matched = typeof event.client_event_id === "string" && this.updateCommand(call, event.client_event_id, "accepted", "Oturuma iletildi. API onayı, önerinin sesli söylendiğini veya uygulandığını doğrulamaz.", kind);
      if (!matched) call.diagnostics?.increment("operatorUnknownAcknowledgements");
    }
    if (event.type === "error") {
      const error = isRecord(event.error) ? event.error : {};
      const message = liveServiceErrorMessage(error);
      if (typeof error.client_event_id === "string" && this.updateCommand(call, error.client_event_id, "error", message)) return;
      this.fail(call, message, "live_error");
    }
    if (event.type === "session.delegation.created" && !call.ending && isRecord(event.delegation) && event.delegation.target === "client" && typeof event.delegation.id === "string" && !call.delegations.has(event.delegation.id)) {
      call.delegations.add(event.delegation.id);
      this.append(call, this.id(), "commentary", NO_TOOLS, "system", event.delegation.id);
    }
  }
  command(sessionId: string, commandId: string, kind: CommandKind, content: string): void {
    this.current?.diagnostics?.increment("operatorCommandRequests");
    if (this.current && this.current.state.localSessionId !== sessionId) this.current.diagnostics?.increment("operatorCommandSessionMismatch");
    const call = this.requireSession(sessionId);
    const reject = (status: number, code: string, message: string): never => {
      call.diagnostics?.increment("operatorCommandRejected");
      throw new PhoneManagerError(status, code, message);
    };
    if (!/^[\w-]{8,128}$/.test(commandId) || !["instructions", "commentary"].includes(kind) || typeof content !== "string") reject(400, "PHONE_INVALID_COMMAND", "Geçerli bir konuşma önerisi veya gizli talimat girin.");
    if (call.state.commands.some((command) => command.id === commandId)) { call.diagnostics?.increment("operatorCommandDuplicates"); return; }
    const error = validateOperatorCommandContent(content, kind);
    if (error) reject(400, "PHONE_INVALID_COMMAND", error);
    if (!call.sessionReady || !call.state.sessionId || call.liveDone || call.ending) reject(409, "PHONE_NOT_LIVE", "Davut’un ses bağlantısı hazır olana kadar bekleyin.");
    if (call.state.commands.length >= 250) reject(429, "PHONE_COMMAND_LIMIT", "Bu görüşmenin yönlendirme sınırına ulaşıldı.");
    if (call.lastInputSentAt === null) call.diagnostics?.increment("operatorCommandsWithoutInput");
    else call.diagnostics?.observe("operatorCommandSinceLastInputMs", this.monotonicNow() - call.lastInputSentAt);
    if (!this.append(call, commandId, kind, content.trim(), "operator")) throw new PhoneManagerError(502, "PHONE_COMMAND_SEND_FAILED", "Komut GPT-Live bağlantısına gönderilemedi. Otomatik tekrar yapılmadı; görüşmenin bağlantı durumunu kontrol edin.");
  }
  private append(call: ActiveCall, id: string, kind: CommandKind, content: string, source: OperatorCommand["source"], delegationId: string | null = null): boolean {
    const command: OperatorCommand = { id, kind, content, source, status: "pending", createdAt: this.now() };
    call.state.commands.push(command);
    if (source === "disclosure") call.state.disclosureStatus = "pending";
    if (source === "operator" && call.diagnostics) call.operatorCommandSentAt.set(id, this.monotonicNow());
    const sent = this.sendLive(call, { type: kind === "instructions" ? "session.instructions.append" : "session.commentary.append", event_id: id, delegation_id: delegationId, content: source === "operator" ? operatorCommandContent(content, kind) : content });
    if (!sent) {
      command.status = "error"; command.message = "Komut GPT-Live bağlantısına gönderilemedi. Otomatik tekrar yapılmadı.";
      call.operatorCommandSentAt.delete(id);
      if (source === "operator") call.diagnostics?.increment("operatorCommandsSendFailed");
      if (source === "disclosure") call.state.disclosureStatus = "error";
    } else if (source === "operator") {
      if (command.status === "pending") command.message = "Komut GPT-Live bağlantısına gönderildi; API onayı bekleniyor.";
      call.diagnostics?.increment("operatorCommandsSent");
      call.diagnostics?.increment(kind === "commentary" ? "operatorCommentarySent" : "operatorInstructionsSent");
    }
    return sent;
  }
  private updateCommand(call: ActiveCall, id: string, status: OperatorCommand["status"], message: string, kind?: CommandKind): boolean {
    const command = call.state.commands.find((entry) => entry.id === id && (!kind || entry.kind === kind));
    if (!command) return false;
    if (command.status !== "pending") return true;
    command.status = status; command.message = message;
    if (command.source === "operator") {
      const sentAt = call.operatorCommandSentAt.get(id);
      if (sentAt !== undefined) call.diagnostics?.observe("operatorCommandAckWaitMs", this.monotonicNow() - sentAt);
      call.operatorCommandSentAt.delete(id);
      if (status === "accepted") {
        call.diagnostics?.increment("operatorCommandsAccepted");
        call.diagnostics?.increment(command.kind === "commentary" ? "operatorCommentaryAccepted" : "operatorInstructionsAccepted");
      } else if (status === "error") call.diagnostics?.increment("operatorCommandsApiErrors");
    }
    if (command.source === "disclosure") {
      call.state.disclosureStatus = status;
      if (status === "error") { call.state.greetingStatus = "failed"; call.state.greetingError = message; this.fail(call, message, "greeting_rejected"); }
    }
    return true;
  }
  async stop(sessionId: string): Promise<void> {
    const call = this.requireSession(sessionId);
    if (["ended", "error"].includes(call.state.status) && call.callDone) return;
    await this.beginEnd(call, "Görüşme sonlandırılıyor; son kullanım bilgileri bekleniyor…", "operator_stop");
  }
  private async beginEnd(call: ActiveCall, message: string, reason: string): Promise<void> {
    if (!call.ending) {
      call.ending = true; call.state.status = "ending"; call.state.phone!.phase = "ending";
      call.state.message = message; call.state.endReason = reason;
      if (call.settings.recordAudio) this.markRecordingEnded(call, call.state.phone!.answeredAt !== null, !["operator_stop", "completed", "time_limit", "close_requested"].includes(reason));
      // A stop request is not proof of telephone termination. Keep the elapsed
      // estimate running while a failed/uncertain hangup could still be billed.
      call.state.endedAt = call.callDone ? this.now() : null; call.state.audioOutputReady = false;
      for (const name of ["dial", "answer", "startup", "greeting"] as const) this.clearTimer(call, name);
      this.recordDiscardedInput(call, call.inputQueue);
      call.inputQueue = []; call.inputBytes = 0;
      this.closeSocket(call.media);
      if (call.sessionReady && !call.liveDone) this.sendLive(call, { type: "session.close", event_id: this.id() }, true);
      else { this.closeSocket(call.live); call.liveDone = true; }
      this.timer(call, "close", this.timings.closeTimeoutMs, () => {
        call.closeExpired = true;
        if (!call.liveDone) { call.liveDone = true; call.state.error ??= "OpenAI son kullanım bilgisi doğrulanamadı."; this.closeSocket(call.live); }
        if (!call.callDone) call.state.error = "Telefonun kapandığı doğrulanamadı. Görüşmeyi Bitir ile yeniden kapatmayı deneyin ve Twilio konsolundan kontrol edin. Yeni arama engellendi.";
        this.maybeFinish(call);
      });
    }
    await this.endProvider(call);
    this.maybeFinish(call);
  }
  private async endProvider(call: ActiveCall): Promise<void> {
    if (call.callDone || !call.callSid) return;
    if (call.stopPromise) return call.stopPromise;
    const status = call.state.phone!.answeredAt === null ? "canceled" : "completed";
    call.stopPromise = (async () => {
      try {
        const result = await this.provider.end(call.callSid!, status);
        if (result.sid !== call.callSid || !TERMINAL.has(result.status)) throw new Error("Unconfirmed call termination");
        this.twilioEnded(call, result.status, result.duration);
      } catch {
        if (!call.callDone) call.state.error = "Twilio telefonun kapandığını doğrulamadı. Görüşmeyi Bitir ile tekrar deneyin veya Twilio konsolundan kapatın. Yeni arama engellendi.";
      } finally { call.stopPromise = null; }
    })();
    return call.stopPromise;
  }
  private twilioEnded(call: ActiveCall, status: string, duration?: string | null): void {
    // The panel may already have archived this terminal snapshot. Late/replayed
    // callbacks and REST responses must not silently change its saved totals.
    if (["ended", "error"].includes(call.state.status)) return;
    call.callDone = true; call.uncertainCreate = false;
    if (call.settings.recordAudio) this.markRecordingEnded(call, call.state.phone!.answeredAt !== null);
    call.state.endedAt ??= this.now();
    if (typeof duration === "string" && /^\d+$/.test(duration) && Number.isSafeInteger(Number(duration))) {
      call.state.phone!.twilioDurationSeconds = Number(duration); call.state.phone!.twilioUsageConfirmed = true;
    }
    if (["busy", "failed", "no-answer"].includes(status)) {
      call.state.error = status === "busy" ? "Aranan numara meşgul." : status === "no-answer" ? "Aranan numara cevap vermedi." : "Twilio telefon aramasını tamamlayamadı.";
    }
    if (!call.ending) void this.beginEnd(call, "Telefon görüşmesi sona erdi; son kullanım bilgileri bekleniyor…", status);
    this.updateCost(call);
    this.maybeFinish(call);
  }
  private capture(call: ActiveCall, action: () => void): void {
    if (!call.settings.recordAudio) return;
    try { action(); }
    catch {
      if (call.state.phone?.recording) call.state.phone.recording.error = "Yerel ses kaydı tamamlanamadı. Görüşme sesi aktarılmaya devam ediyor; kayıt durumunu arşivden kontrol edin.";
    }
  }
  private markRecordingEnded(call: ActiveCall, answered: boolean, partial = false): void {
    try { this.recordings!.markEnded(call.state.localSessionId!, answered, partial); }
    catch { call.state.error = "Görüşme sonlandı; ses kaydının yerel durumu güncellenemedi. Ses kaydı durumunu arşivden yenileyin."; }
  }
  private maybeFinish(call: ActiveCall): void {
    if (!call.ending || !call.callDone || !call.liveDone || (!call.state.phone!.twilioUsageConfirmed && !call.closeExpired)) return;
    if (["ended", "error"].includes(call.state.status)) return;
    for (const key of Object.keys(call.timers) as (keyof ActiveCall["timers"])[]) this.clearTimer(call, key);
    this.closeSocket(call.media); this.closeSocket(call.live);
    call.state.status = call.state.error ? "error" : "ended"; call.state.phone!.phase = call.state.error ? "error" : "ended";
    call.state.message = call.state.error ?? "Telefon görüşmesi sona erdi.";
    call.state.commands = call.state.commands.map((command) => {
      if (command.status !== "pending") return command;
      if (command.source === "operator") call.diagnostics?.increment("operatorCommandsUnconfirmed");
      return { ...command, status: "unconfirmed", message: "Görüşme sona ermeden API onayı alınamadı." };
    });
    call.operatorCommandSentAt.clear();
    call.diagnostics?.point("ended");
    call.diagnostics?.finish();
    if (call.state.disclosureStatus === "pending") call.state.disclosureStatus = "unconfirmed";
    this.updateCost(call);
    this.timer(call, "retention", this.timings.retentionMs, () => {
      // A browser can recover a completed call during this hour. No persistent
      // server transcript store exists, and potentially active calls never expire.
      this.archived.add(call.state.localSessionId!);
      this.current = null;
    });
  }
  archive(sessionId: string): void {
    if (this.archived.has(sessionId)) return;
    const call = this.requireSession(sessionId);
    if (!call.callDone || !["ended", "error"].includes(call.state.status)) throw new PhoneManagerError(409, "PHONE_STILL_ACTIVE", "Telefonun kapandığı doğrulanmadan oturum temizlenemez. Twilio konsolunu kontrol edin.");
    this.clearTimer(call, "retention");
    this.archived.add(sessionId); this.current = null;
  }
  private fail(call: ActiveCall, message: string, reason: string): void {
    if (this.current !== call || ["ended", "error"].includes(call.state.status)) return;
    call.state.error = message;
    void this.beginEnd(call, message, reason);
  }
  private recordDiscardedInput(call: ActiveCall, packets: ActiveCall["inputQueue"]): void {
    if (!call.diagnostics || !packets.length) return;
    call.diagnostics.count("inputQueueDiscardedFrames", packets.length);
    call.diagnostics.count("inputBytesDiscarded", packets.reduce((bytes, { payload }) => bytes + mulawDurationMs(payload) * 8, 0));
  }
  private forwardInput(call: ActiveCall, payload: string, receivedAt: number | null, queued: boolean): boolean {
    call.diagnostics?.observe("liveSocketBufferedBytes", call.live?.bufferedAmount ?? 0);
    const dispatchedAt = call.diagnostics ? this.monotonicNow() : null;
    const sent = this.sendLive(call, { type: "session.input_audio.append", audio: payload });
    if (!sent) call.diagnostics?.increment("inputSendFailedFrames");
    if (sent && dispatchedAt !== null && receivedAt !== null) {
      call.lastInputSentAt = this.monotonicNow();
      call.diagnostics!.increment("inputSentFrames");
      call.diagnostics!.count("inputBytesSent", mulawDurationMs(payload) * 8);
      if (queued) call.diagnostics!.increment("inputQueueFlushedFrames");
      call.diagnostics!.observe("inputForwardMs", this.monotonicNow() - dispatchedAt);
      if (queued) call.diagnostics!.observe("preSessionQueueWaitMs", dispatchedAt - receivedAt);
    }
    return sent;
  }
  private sendLive(call: ActiveCall, event: Record<string, unknown>, closing = false): boolean {
    if (call.ending && !closing) return false;
    if (!call.live || call.live.readyState !== OPEN || call.live.bufferedAmount > MAX_BUFFER) {
      if (!closing) this.fail(call, "OpenAI ses bağlantısı hazır değil veya biriken ses sınırı aşıldı.", "live_backpressure");
      return false;
    }
    try { call.live.send(JSON.stringify(event)); return true; }
    catch { if (!closing) this.fail(call, "OpenAI ses bağlantısına veri gönderilemedi.", "live_send_error"); return false; }
  }
  private updateCost(call: ActiveCall): void {
    const phone = call.state.phone!;
    if (!phone.twilioUsageConfirmed && phone.answeredAt !== null) phone.twilioDurationSeconds = Math.max(0, ((call.state.endedAt ?? this.now()) - phone.answeredAt) / 1000);
    const seconds = phone.twilioDurationSeconds;
    // Twilio voice and Media Streams are separately metered; use conservative minute rounding.
    phone.twilioEstimatedCostUsd = seconds !== null && phone.twilioVoicePricePerMinuteUsd !== null && phone.twilioMediaPricePerMinuteUsd !== null
      ? Math.ceil(seconds / 60) * (phone.twilioVoicePricePerMinuteUsd + phone.twilioMediaPricePerMinuteUsd) : null;
  }
  private timer(call: ActiveCall, name: keyof ActiveCall["timers"], ms: number, callback: () => void): void {
    this.clearTimer(call, name);
    call.timers[name] = setTimeout(() => { delete call.timers[name]; if (this.current === call) callback(); }, ms);
    call.timers[name]!.unref?.();
  }
  private clearTimer(call: ActiveCall, name: keyof ActiveCall["timers"]): void { if (call.timers[name]) clearTimeout(call.timers[name]); delete call.timers[name]; }
  private closeSocket(socket: PhoneSocket | null): void {
    if (!socket || socket.readyState > OPEN) return;
    try { if (socket.readyState === OPEN) socket.close(1000, "Call ended"); else socket.terminate(); } catch { /* Cleanup cannot expose provider errors. */ }
  }
  async shutdown(): Promise<void> {
    const call = this.current;
    if (!call) return;
    await this.beginEnd(call, "Telefon sunucusu kapatılıyor.", "server_shutdown");
    for (const key of Object.keys(call.timers) as (keyof ActiveCall["timers"])[]) this.clearTimer(call, key);
    this.closeSocket(call.media); this.closeSocket(call.live);
  }
}

function validAudio(payload: unknown): payload is string {
  return typeof payload === "string" && payload.length > 0 && payload.length <= 64_000 && payload.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(payload);
}

function numericMediaField(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

/** Exact G.711 duration from validated base64 length; no audio decoding/copying. */
function mulawDurationMs(payload: string): number {
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return (payload.length * 0.75 - padding) / 8;
}
