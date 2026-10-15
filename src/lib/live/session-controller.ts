import { liveServiceErrorMessage, localErrorMessage, UserFacingError } from "./error-messages";
import { BrowserWebRTCTransport, browserAudioError, listAudioInputs } from "./browser-transport";
import { DEFAULT_VOICE } from "../validation";
import {
  acknowledgementKind, closedReasonMessage, createInitialState, DISCLOSURE_INSTRUCTION,
  isRecord, operatorCommandContent, parseLiveEvent, transcriptFragment, UNAVAILABLE_BACKEND_RESULT, usageSeconds, validateOperatorCommandContent,
} from "./protocol";
import type { AudioInputDevice, CommandKind, LiveSessionState, LiveTransport, OperatorCommand, StartSessionOptions, TransportFactory } from "./types";

export { createInitialState } from "./protocol";

const PLAYBACK_BLOCKED_MESSAGE = "Ses çalma engellendi. Davut’un Sesini Aç düğmesine basın veya tarayıcının ses kontrollerini kullanın.";

export interface ControllerDependencies {
  transportFactory?: TransportFactory;
  enumerateInputs?: (requestPermission: boolean) => Promise<AudioInputDevice[]>;
  now?: () => number;
  startupTimeoutMs?: number;
  closeTimeoutMs?: number;
  greetingTimeoutMs?: number;
}

/** Transport-independent session state machine, consumable by useSyncExternalStore. */
export class LiveSessionController {
  private state = createInitialState();
  private readonly listeners = new Set<() => void>();
  private readonly seenEvents = new Set<string>();
  private readonly handledDelegations = new Set<string>();
  private readonly factory: TransportFactory;
  private readonly enumerateInputs: (requestPermission: boolean) => Promise<AudioInputDevice[]>;
  private readonly now: () => number;
  private transport: LiveTransport | null = null;
  private abort: AbortController | null = null;
  private generation = 0;
  private deviceGeneration = 0;
  private nextEvent = 0;
  private disposed = false;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private closeTimer: ReturnType<typeof setTimeout> | null = null;
  private limitTimer: ReturnType<typeof setTimeout> | null = null;
  private greetingTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly startupTimeoutMs: number;
  private readonly closeTimeoutMs: number;
  private readonly greetingTimeoutMs: number;

  constructor(private readonly audio: HTMLAudioElement, dependencies: ControllerDependencies = {}) {
    this.factory = dependencies.transportFactory ?? ((audio, callbacks) => new BrowserWebRTCTransport(audio, callbacks));
    this.enumerateInputs = dependencies.enumerateInputs ?? listAudioInputs;
    this.now = dependencies.now ?? Date.now;
    this.startupTimeoutMs = dependencies.startupTimeoutMs ?? 45_000;
    this.closeTimeoutMs = dependencies.closeTimeoutMs ?? 15_000;
    this.greetingTimeoutMs = dependencies.greetingTimeoutMs ?? 20_000;
    if (typeof navigator !== "undefined") navigator.mediaDevices?.addEventListener("devicechange", this.onDeviceChange);
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", this.onPageHide);
      document.addEventListener("visibilitychange", this.onVisibilityChange);
    }
  }

  getSnapshot = (): LiveSessionState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private patch(update: Partial<LiveSessionState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...update };
    for (const listener of this.listeners) listener();
  }

  private id(prefix: string): string {
    this.nextEvent += 1;
    return `davut_${prefix}_${this.generation}_${this.nextEvent}`;
  }

  async refreshAudioInputs(requestPermission = false): Promise<void> {
    if (this.disposed) return;
    const request = ++this.deviceGeneration;
    this.patch({ devicesLoading: true, microphoneError: null });
    try {
      const devices = await this.enumerateInputs(requestPermission && !["connecting", "live", "ending"].includes(this.state.status));
      if (this.disposed || request !== this.deviceGeneration) return;
      this.patch({
        audioInputs: devices, devicesLoading: false,
        microphoneError: devices.length ? null : "Mikrofon bulunamadı. Bluetooth kulaklığınızı bağlayıp mikrofon listesini yenileyin. Kulaklık bağlıysa tarayıcıdan ve macOS ayarlarından mikrofon erişimine izin verin.",
      });
    } catch (error) {
      if (!this.disposed && request === this.deviceGeneration) this.patch({ devicesLoading: false, microphoneError: browserAudioError(error) });
    }
  }

  async start(options: StartSessionOptions): Promise<void> {
    if (this.disposed || ["connecting", "live", "ending"].includes(this.state.status)) return;
    if (this.state.startedAt !== null) {
      this.patch({ error: "Önce tamamlanan görüşmeyi arşive kaydedin veya dışa aktarın. Kayıt korunmadan yeni görüşme başlatılamaz." });
      return;
    }
    if (!Number.isInteger(options.limitMinutes) || options.limitMinutes < 1 || options.limitMinutes > 60) {
      this.patch({ error: "Görüşme sınırını 1–60 dakika arasında tam sayı olarak girin." });
      return;
    }
    this.cleanup();
    const generation = ++this.generation;
    this.seenEvents.clear();
    this.handledDelegations.clear();
    const { audioInputs, devicesLoading, volume } = this.state;
    this.patch({
      ...createInitialState(), audioInputs, devicesLoading, volume, limitMinutes: options.limitMinutes,
      localSessionId: crypto.randomUUID(), participantName: options.name.trim(),
      sessionType: options.sessionType ?? "browser", voice: options.voice ?? DEFAULT_VOICE,
      status: "connecting", greetingStatus: "waiting", message: "Mikrofon erişimi isteniyor ve güvenli ses bağlantısı kuruluyor…",
    });
    this.abort = new AbortController();
    const current = () => !this.disposed && generation === this.generation;
    const transport = this.factory(this.audio, {
      onEvent: (data) => { if (current()) this.onEvent(data); },
      onFailure: (message) => { if (current()) this.fail(message); },
      onPlaybackBlocked: (playbackBlocked) => {
        if (!current()) return;
        this.patch({ playbackBlocked, ...(!playbackBlocked && this.state.error === PLAYBACK_BLOCKED_MESSAGE ? { error: null } : {}) });
        if (playbackBlocked && this.state.greetingStatus === "waiting") this.clearGreetingTimer();
        if (!playbackBlocked) this.tryGreeting();
      },
      onAudioOutputReady: (audioOutputReady) => {
        if (!current()) return;
        this.patch({ audioOutputReady });
        this.tryGreeting();
      },
      onMicrophoneEnded: () => {
        if (!current()) return;
        const message = "Mikrofon bağlantısı kesildi. Yeni bir test başlatmadan önce Bluetooth kulaklığınızı yeniden bağlayın.";
        this.patch({ microphoneError: message, error: message, endReason: "microphone_lost" });
        this.stop("Mikrofon bağlantısı kesildi. Görüşme sonlandırılıyor…");
        void this.refreshAudioInputs();
      },
      onConnectionState: (connection) => {
        if (!current() || this.state.status !== "live") return;
        this.patch({ message: connection === "connected" ? this.connectionMessage() : "Bağlantı kesintiye uğradı. Yeniden bağlanılması bekleniyor…" });
      },
    });
    this.transport = transport;
    transport.setVolume(volume);
    this.startupTimer = setTimeout(() => {
      if (current() && this.state.status === "connecting") this.fail("Görüşme başlangıç onayı beklenirken zaman aşımına uğradı. Mikrofon iznini, API anahtarını ve ağ bağlantısını kontrol edip yeniden deneyin.");
    }, this.startupTimeoutMs);
    try {
      const result = await transport.connect(options, this.abort.signal);
      if (!current()) { transport.close(); return; }
      if (this.state.status === "connecting" || this.state.status === "live") this.patch({
        sessionId: result.sessionId,
        ...(this.state.status === "connecting" ? { message: "WebRTC bağlantısı kuruldu. Görüşmenin başlaması bekleniyor…" } : {}),
      });
      void this.refreshAudioInputs();
    } catch (error) {
      if (!current()) return;
      this.fail(browserAudioError(error));
    }
  }

  private onEvent(data: unknown): void {
    const event = parseLiveEvent(data);
    if (!event) {
      this.patch({ error: "Okunamayan bir canlı görüşme olayı alındı. Bağlantı izlenmeye devam ediyor." });
      return;
    }
    if (typeof event.event_id === "string") {
      if (this.seenEvents.has(event.event_id)) return;
      this.seenEvents.add(event.event_id);
    }

    if (event.type === "session.started") {
      if (this.state.status !== "connecting") return;
      if (!isRecord(event.session) || typeof event.session.id !== "string") {
        this.fail("Hizmet, geçerli bir görüşme kimliği olmadan başlangıç onayı gönderdi.");
        return;
      }
      if (this.startupTimer) clearTimeout(this.startupTimer);
      this.startupTimer = null;
      this.patch({ status: "live", sessionId: event.session.id, startedAt: this.now(), message: "Bağlantı kuruldu. Açılış için ses çıkışı hazırlanıyor…", error: null });
      this.scheduleLimit();
      // Never send session.start: POST /v1/live/sessions started this session.
      this.tryGreeting();
      return;
    }

    if (event.type === "session.closed") {
      const seconds = usageSeconds(event);
      const closedWithError = this.state.endReason === "microphone_lost" || event.reason === "connection_lost" || event.reason === "content";
      const message = closedReasonMessage(event.reason) + (seconds === null ? " Son kullanım bilgisi iletilmedi." : " Son kullanım bilgisi doğrulandı.");
      // Finalize commands and fence the old transport before publishing the
      // terminal snapshot: subscribers can archive/reset synchronously.
      const finalCommands = this.pendingUnconfirmed("Bu komut için onay gelmeden görüşme sona erdi.");
      this.generation += 1;
      this.cleanup();
      this.patch({
        ...finalCommands,
        status: closedWithError ? "error" : "ended", endedAt: this.state.endedAt ?? this.now(),
        endReason: this.state.endReason ?? (typeof event.reason === "string" ? event.reason : "closed"),
        usageSeconds: seconds ?? this.state.usageSeconds, finalUsageConfirmed: seconds !== null,
        message,
        error: closedWithError
          ? (this.state.endReason === "microphone_lost" ? this.state.microphoneError ?? message : message)
          : this.state.error,
        playbackBlocked: false, audioOutputReady: false,
      });
      return;
    }

    if (event.type === "session.usage.updated") {
      const seconds = usageSeconds(event);
      if (seconds !== null) this.patch({ usageSeconds: seconds });
      return;
    }

    if (event.type === "session.delegation.created") {
      const delegation = event.delegation;
      if (this.state.status === "live" && isRecord(delegation) && delegation.target === "client" && typeof delegation.id === "string" && !this.handledDelegations.has(delegation.id)) {
        this.handledDelegations.add(delegation.id);
        // No external backend is configured. Return a truthful result through
        // the documented client-delegation path instead of leaving it waiting.
        this.append(UNAVAILABLE_BACKEND_RESULT, "commentary", "system", delegation.id);
      }
      return;
    }

    const fragment = transcriptFragment(event, this.id("fragment"));
    if (fragment) {
      // Append exactly as delivered; preserve timestamps separately for display
      // grouping so overlapping captions never alter another speaker's text.
      const openingOutput = fragment.speaker === "davut" && fragment.text.trim().length > 0 &&
        (this.state.greetingStatus === "sent" || this.state.greetingStatus === "failed") &&
        this.state.commands.some((command) => command.source === "disclosure");
      if (openingOutput) this.clearGreetingTimer();
      this.patch({
        transcripts: [...this.state.transcripts, fragment],
        ...(openingOutput ? { greetingStatus: "output-observed" as const, greetingError: null, message: "Davut’un konuşma metni alınıyor. Ses çıkışını kulaklığınızdan kontrol edebilirsiniz." } : {}),
      });
      return;
    }

    const kind = acknowledgementKind(event.type as string);
    if (kind && typeof event.client_event_id === "string") {
      this.updateCommand(event.client_event_id, "accepted", "Oturuma iletildi. API onayı, bağlama iletimi gösterir; talimatın uygulandığını veya sesli söylendiğini doğrulamaz.", kind);
      return;
    }

    if (event.type === "error") {
      const error = isRecord(event.error) ? event.error : {};
      const message = liveServiceErrorMessage(error);
      if (typeof error.client_event_id === "string") {
        const found = this.updateCommand(error.client_event_id, "error", message);
        if (!found) this.patch({ error: message });
      } else if (this.state.status === "connecting") this.fail(message);
      else this.patch({ error: message });
    }
  }

  private connectionMessage(): string {
    if (this.state.greetingStatus === "waiting") return "Bağlantı kuruldu. Açılış için ses çıkışı hazırlanıyor…";
    if (this.state.greetingStatus === "sent") return "Açılış istendi. Davut’un konuşma üretmesi bekleniyor…";
    if (this.state.greetingStatus === "failed") return "Bağlantı açık; otomatik açılış doğrulanamadı.";
    return "Canlı ses bağlantısı kuruldu";
  }

  private clearGreetingTimer(): void {
    if (this.greetingTimer) clearTimeout(this.greetingTimer);
    this.greetingTimer = null;
  }

  private tryGreeting(): void {
    if (this.state.status !== "live" || this.state.greetingStatus !== "waiting") return;
    if (this.state.playbackBlocked) {
      this.clearGreetingTimer();
      return;
    }
    if (!this.state.audioOutputReady) {
      if (!this.greetingTimer) this.greetingTimer = setTimeout(() => {
        this.greetingTimer = null;
        if (this.state.status === "live" && this.state.greetingStatus === "waiting") this.patch({
          greetingStatus: "failed",
          greetingError: "Ses çıkışı zamanında hazır olmadı; otomatik açılış gönderilmedi. Kulaklık ve tarayıcı ses izinlerini kontrol edin, ardından görüşmeyi bitirip yeni bir test başlatın. Otomatik yeniden deneme yapılmadı.",
          message: "Bağlantı açık; ses çıkışı hazırlanamadı.",
        });
      }, this.greetingTimeoutMs);
      return;
    }
    this.clearGreetingTimer();
    // Set the guard before sending: duplicate session events, output readiness
    // callbacks and reconnects must never issue a second opening instruction.
    this.patch({ greetingStatus: "sent", greetingError: null, message: "Açılış istendi. Davut’un konuşma üretmesi bekleniyor…" });
    this.append(DISCLOSURE_INSTRUCTION, "instructions", "disclosure");
    if (this.getSnapshot().greetingStatus !== "sent") return;
    this.greetingTimer = setTimeout(() => {
      this.greetingTimer = null;
      if (this.state.status === "live" && this.state.greetingStatus === "sent") this.patch({
        greetingStatus: "failed",
        greetingError: "Açılış isteği gönderildi ancak Davut’un konuşma metni henüz gelmedi. Ses duyuyorsanız transkript gecikiyor olabilir. Ses çıkışını kontrol edin; sessizlik sürerse görüşmeyi bitirip yeni bir test başlatın. Selamlama otomatik olarak tekrarlanmadı.",
        message: "Bağlantı açık; otomatik açılış doğrulanamadı.",
      });
    }, this.greetingTimeoutMs);
  }

  sendInstruction(content: string, kind: CommandKind): void {
    if (this.disposed) return;
    const validation = validateOperatorCommandContent(content, kind);
    if (validation) { this.patch({ error: validation }); return; }
    if (this.state.status !== "live") {
      this.patch({ error: "Operatör talimatı göndermeden önce görüşmenin başlamasını bekleyin." });
      return;
    }
    this.append(content, kind, "operator");
  }

  private append(content: string, kind: CommandKind, source: "operator" | "disclosure" | "system", delegationId: string | null = null): void {
    const id = this.id(source);
    const command: OperatorCommand = { id, kind, content, source, status: "pending", createdAt: this.now() };
    this.patch({ commands: [...this.state.commands, command], error: null, ...(source === "disclosure" ? { disclosureStatus: "pending" as const } : {}) });
    try {
      if (!this.transport || this.state.status !== "live") throw new UserFacingError("Canlı görüşme henüz hazır değil.");
      this.transport.send({ type: kind === "instructions" ? "session.instructions.append" : "session.commentary.append", event_id: id, delegation_id: delegationId, content: source === "operator" ? operatorCommandContent(content, kind) : content });
    } catch (error) {
      this.updateCommand(id, "error", localErrorMessage(error, "Operatör talimatı gönderilemedi."));
    }
  }

  private updateCommand(id: string, status: OperatorCommand["status"], message: string, kind?: CommandKind): boolean {
    const command = this.state.commands.find((item) => item.id === id && (!kind || item.kind === kind));
    if (!command) return false;
    const greetingFailed = command.source === "disclosure" && status === "error";
    if (greetingFailed) this.clearGreetingTimer();
    this.patch({
      commands: this.state.commands.map((item) => item.id === id ? { ...item, status, message } : item),
      ...(command.source === "disclosure" ? { disclosureStatus: status } : {}),
      ...(greetingFailed ? { greetingStatus: "failed" as const, greetingError: `Otomatik açılış isteği iletilemedi. ${message} Selamlama otomatik olarak tekrarlanmayacak.`, message: "Bağlantı açık; otomatik açılış başarısız." } : {}),
      ...(status === "error" ? { error: message } : {}),
    });
    return true;
  }

  private pendingUnconfirmed(message: string): Partial<LiveSessionState> {
    return {
      commands: this.state.commands.map((command) => command.status === "pending" ? { ...command, status: "unconfirmed", message } : command),
      ...(this.state.disclosureStatus === "pending" ? { disclosureStatus: "unconfirmed" as const } : {}),
    };
  }

  /** Call only after the terminal snapshot has been safely archived/exported. */
  resetCompletedSession(): boolean {
    if (this.disposed || !["ended", "error"].includes(this.state.status)) return false;
    this.generation += 1;
    this.cleanup();
    this.seenEvents.clear();
    this.handledDelegations.clear();
    const { audioInputs, devicesLoading, volume, limitMinutes, participantName, voice, sessionType, microphoneError } = this.state;
    this.patch({ ...createInitialState(), audioInputs, devicesLoading, volume, limitMinutes, participantName, voice, sessionType, microphoneError });
    return true;
  }

  stop(reason = "Görüşme sonlandırılıyor ve son kullanım bilgisi bekleniyor…"): void {
    if (this.disposed || !["connecting", "live"].includes(this.state.status)) return;
    if (this.state.status === "connecting") {
      this.generation += 1;
      this.cleanup();
      this.patch({ status: "ended", endedAt: this.now(), endReason: "startup_cancelled", message: "Görüşmenin başlatılması iptal edildi. Mikrofon kapatıldı.", finalUsageConfirmed: false, playbackBlocked: false, audioOutputReady: false });
      return;
    }
    if (this.limitTimer) clearTimeout(this.limitTimer);
    this.limitTimer = null;
    this.clearGreetingTimer();
    this.patch({ status: "ending", endedAt: this.now(), message: reason, playbackBlocked: false, audioOutputReady: false });
    // Stop capture/playback immediately, but keep peer and event channel alive
    // until session.closed so the service can drain and report final usage.
    this.transport?.releaseMedia();
    this.closeTimer = setTimeout(() => {
      if (this.state.status === "ending") this.fail("Görüşme durduruldu ancak kapanış onayı gelmedi. Son kullanım bilgisi doğrulanamadı.");
    }, this.closeTimeoutMs);
    try {
      if (!this.transport) throw new UserFacingError("Canlı görüşme bağlantısı kullanılamıyor.");
      this.transport.send({ type: "session.close", event_id: this.id("close") });
    } catch (error) {
      this.fail(`${localErrorMessage(error, "Canlı görüşmenin kapanışı doğrulanamadı.")} Son kullanım bilgisi doğrulanamadı.`);
    }
  }

  setLimitMinutes(limitMinutes: number): void {
    if (!Number.isInteger(limitMinutes) || limitMinutes < 1 || limitMinutes > 60) {
      this.patch({ error: "Görüşme sınırını 1–60 dakika arasında tam sayı olarak girin." });
      return;
    }
    this.patch({ limitMinutes });
    this.scheduleLimit();
  }

  private scheduleLimit(): void {
    if (this.limitTimer) clearTimeout(this.limitTimer);
    this.limitTimer = null;
    if (this.state.status !== "live" || this.state.startedAt === null) return;
    const remaining = this.state.startedAt + this.state.limitMinutes * 60_000 - this.now();
    if (remaining <= 0) { this.stop("Görüşme süresi sınırına ulaşıldı. Görüşme sonlandırılıyor…"); return; }
    this.limitTimer = setTimeout(() => this.scheduleLimit(), remaining);
  }

  setMicrophoneMuted(micMuted: boolean): void {
    this.transport?.setMicrophoneMuted(micMuted);
    this.patch({ micMuted });
  }

  setVolume(volume: number): void {
    if (!Number.isFinite(volume)) return;
    const safeVolume = Math.max(0, Math.min(1, volume));
    this.audio.volume = safeVolume;
    this.transport?.setVolume(safeVolume);
    this.patch({ volume: safeVolume });
  }

  async resumeAudio(): Promise<void> {
    const generation = this.generation;
    const transport = this.transport;
    if (this.disposed || !transport || !["connecting", "live"].includes(this.state.status)) return;
    try {
      await transport.resumeAudio();
    } catch {
      // A pending play() can reject when old media is released. It must not
      // overwrite a closing session or a fresh session's playback state.
      if (this.disposed || generation !== this.generation || transport !== this.transport || !["connecting", "live"].includes(this.state.status)) return;
      this.patch({ playbackBlocked: true, error: PLAYBACK_BLOCKED_MESSAGE });
    }
  }

  private fail(message: string, endReason?: string): void {
    if (this.disposed || ["ended", "error", "idle"].includes(this.state.status)) return;
    this.generation += 1;
    this.cleanup();
    this.patch({ ...this.pendingUnconfirmed("Bağlantı, onay alınmadan sona erdi."), status: "error", error: message, message, endReason: endReason ?? this.state.endReason ?? "connection_error", endedAt: this.state.endedAt ?? this.now(), finalUsageConfirmed: false, playbackBlocked: false, audioOutputReady: false });
  }

  private cleanup(): void {
    if (this.startupTimer) clearTimeout(this.startupTimer);
    if (this.closeTimer) clearTimeout(this.closeTimer);
    if (this.limitTimer) clearTimeout(this.limitTimer);
    this.clearGreetingTimer();
    this.startupTimer = this.closeTimer = this.limitTimer = null;
    this.abort?.abort();
    this.abort = null;
    this.transport?.close();
    this.transport = null;
  }

  private onDeviceChange = (): void => { void this.refreshAudioInputs(); };
  private onPageHide = (): void => {
    if (this.disposed) return;
    this.stop("Sayfadan çıkılıyor; görüşme sonlandırılıyor…");
    if (this.state.startedAt !== null && ["live", "ending"].includes(this.state.status)) {
      // The browser cannot await the service here. Publish captured text to
      // synchronous archive subscribers before dispose removes listeners.
      // A missing final event means both usage and trailing text are incomplete.
      this.fail("Sayfa kapatıldığı veya yenilendiği için görüşme kesildi. Yalnızca bu ana kadar alınan metin korunabildi; son transkript parçaları ve son kullanım bilgisi doğrulanamadı.", "page_closed");
    }
    this.dispose();
  };
  private onVisibilityChange = (): void => { if (document.visibilityState === "visible") this.scheduleLimit(); };

  dispose(): void {
    if (this.disposed) return;
    this.stop("Kontrol merkezinden çıkılıyor.");
    this.generation += 1;
    this.deviceGeneration += 1;
    this.cleanup();
    this.disposed = true;
    this.listeners.clear();
    if (typeof navigator !== "undefined") navigator.mediaDevices?.removeEventListener("devicechange", this.onDeviceChange);
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", this.onPageHide);
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
    }
  }
}
