import { localErrorMessage, UserFacingError } from "./error-messages";
import { isRecord } from "./protocol";
import type { AudioInputDevice, LiveCommand, LiveTransport, StartSessionOptions, TransportCallbacks } from "./types";

export function browserAudioError(error: unknown): string {
  const name = isRecord(error) && typeof error.name === "string" ? error.name : error instanceof Error ? error.name : "";
  if (name === "NotFoundError" || name === "DevicesNotFoundError") return "Mikrofon bulunamadı. Bluetooth kulaklığınızı bağlayın, macOS Ses ayarlarından mikrofonunu seçin ve mikrofon listesini yenileyin.";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") return "Mikrofon erişimine izin verilmedi. Tarayıcıda localhost için ve macOS Gizlilik ve Güvenlik → Mikrofon ayarlarında erişime izin verip yeniden deneyin.";
  if (name === "NotReadableError" || name === "TrackStartError") return "Mikrofon kullanılamıyor. Kulaklığınızı yeniden bağlayın, mikrofonu kullanan diğer uygulamaları kapatın ve tekrar deneyin.";
  if (name === "OverconstrainedError") return "Seçili mikrofon artık kullanılamıyor. Mikrofon listesini yenileyip kulaklığınızı yeniden seçin.";
  if (name === "SecurityError") return "Mikrofon erişimi için localhost veya HTTPS bağlantısı ve tarayıcı izni gerekiyor.";
  return localErrorMessage(error, "Mikrofona veya ses bağlantısına erişilemedi. Mikrofonu, tarayıcı izinlerini ve ağ bağlantısını kontrol edin.");
}

export async function listAudioInputs(requestPermission = false): Promise<AudioInputDevice[]> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) throw new UserFacingError("Bu tarayıcı mikrofonları listeleyemiyor. Güncel bir tarayıcıyla localhost veya HTTPS üzerinden açın.");
  let permissionStream: MediaStream | undefined;
  try {
    if (requestPermission) permissionStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((device) => device.kind === "audioinput").map((device, index) => ({
      deviceId: device.deviceId,
      label: device.label || (device.deviceId === "default" ? "Sistemin varsayılan mikrofonu" : `Mikrofon ${index + 1} (adını görmek için erişime izin verin)`),
    }));
  } finally {
    permissionStream?.getTracks().forEach((track) => track.stop());
  }
}

function abortError(): DOMException {
  return new DOMException("Görüşmenin başlatılması iptal edildi", "AbortError");
}

/** Browser media and WebRTC only. Session semantics live in the controller. */
export class BrowserWebRTCTransport implements LiveTransport {
  private peer: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;
  private microphone: MediaStream | null = null;
  private closed = false;
  private mediaReleased = false;
  private removeAbortListener: (() => void) | null = null;
  private disconnectedTimer: ReturnType<typeof setTimeout> | null = null;
  private outputReadyTimer: ReturnType<typeof setTimeout> | null = null;
  private outputReady = false;
  private playbackBlocked = false;
  private muted = false;
  private volume = 0.85;

  constructor(private readonly audio: HTMLAudioElement, private readonly callbacks: TransportCallbacks) {}

  async connect(options: StartSessionOptions, signal: AbortSignal): Promise<{ sessionId: string }> {
    if (typeof RTCPeerConnection === "undefined" || !navigator.mediaDevices?.getUserMedia) throw new UserFacingError("Tarayıcıdan sesli görüşme için WebRTC desteği ve mikrofon erişimi gerekiyor. Uygulamayı güncel Chrome, Edge veya Safari ile localhost üzerinden açın.");
    const abort = () => this.close();
    signal.addEventListener("abort", abort, { once: true });
    this.removeAbortListener = () => signal.removeEventListener("abort", abort);
    const assertOpen = () => { if (signal.aborted || this.closed) throw abortError(); };
    assertOpen();

    const peer = new RTCPeerConnection();
    this.peer = peer;
    this.audio.autoplay = true;
    this.audio.volume = this.volume;
    peer.addEventListener("track", (event) => {
      if (this.closed || this.mediaReleased || event.track.kind !== "audio") return;
      this.audio.srcObject = new MediaStream([event.track]);
      void this.resumeAudio().catch(() => {});
      this.scheduleOutputReadiness();
    });
    peer.addEventListener("connectionstatechange", () => {
      if (this.closed) return;
      if (peer.connectionState === "failed") this.callbacks.onFailure("WebRTC bağlantısı kurulamadı. Ağ bağlantınızı kontrol edip yeni bir tarayıcı testi başlatın.");
      else if (peer.connectionState === "disconnected") {
        this.callbacks.onConnectionState("disconnected");
        if (!this.disconnectedTimer) this.disconnectedTimer = setTimeout(() => {
          this.disconnectedTimer = null;
          if (!this.closed && peer.connectionState === "disconnected") this.callbacks.onFailure("WebRTC bağlantısı kesildi. Son kullanım bilgisi doğrulanamadı.");
        }, 8_000);
      } else if (peer.connectionState === "connected") {
        if (this.disconnectedTimer) clearTimeout(this.disconnectedTimer);
        this.disconnectedTimer = null;
        this.callbacks.onConnectionState("connected");
      } else if (peer.connectionState === "closed") this.callbacks.onFailure("WebRTC bağlantısı, görüşmenin sonlandığı doğrulanmadan kapandı.");
      if (peer.connectionState !== "connected") this.publishOutputReadiness();
      this.scheduleOutputReadiness();
    });

    // Do not reject a hidden device list before asking for permission: browsers
    // can deliberately hide devices until access has been granted.
    const microphone = await navigator.mediaDevices.getUserMedia({
      audio: {
        ...(options.deviceId ? { deviceId: { exact: options.deviceId } } : {}),
        echoCancellation: true, noiseSuppression: true, autoGainControl: true,
      },
      video: false,
    });
    if (signal.aborted || this.closed) {
      microphone.getTracks().forEach((track) => track.stop());
      throw abortError();
    }
    this.microphone = microphone;
    if (!microphone.getAudioTracks().length) throw new UserFacingError("Mikrofondan ses alınamadı. Mikrofonlu bir kulaklık bağlayıp yeniden deneyin.");
    for (const track of microphone.getAudioTracks()) {
      track.enabled = !this.muted;
      track.addEventListener("ended", () => {
        if (!this.closed && !this.mediaReleased) this.callbacks.onMicrophoneEnded();
      });
      peer.addTrack(track, microphone);
    }

    const channel = peer.createDataChannel("oai-events");
    this.channel = channel;
    channel.addEventListener("open", () => this.scheduleOutputReadiness());
    channel.addEventListener("message", ({ data }) => { if (!this.closed) this.callbacks.onEvent(data); });
    channel.addEventListener("error", () => { if (!this.closed) this.callbacks.onFailure("Canlı görüşmenin veri kanalında hata oluştu. Son kullanım bilgisi doğrulanamadı."); });
    channel.addEventListener("close", () => { if (!this.closed) this.callbacks.onFailure("Görüşmenin kapanış onayı gelmeden veri kanalı kapandı. Son kullanım bilgisi doğrulanamadı."); });

    const offer = await peer.createOffer();
    assertOpen();
    await peer.setLocalDescription(offer);
    await this.waitForIce(peer, signal);
    assertOpen();
    const sdp = peer.localDescription?.sdp;
    if (!sdp) throw new UserFacingError("Tarayıcı, SDP bağlantı teklifini oluşturamadı.");
    const response = await fetch("/api/live/session", {
      method: "POST", headers: { "Content-Type": "application/json" }, signal,
      body: JSON.stringify({ sdp, name: options.name, mission: options.mission, ...(options.phone ? { phone: options.phone } : {}), limitMinutes: options.limitMinutes, voice: options.voice }),
    });
    const result: unknown = await response.json().catch(() => null);
    assertOpen();
    if (!response.ok) {
      const message = isRecord(result) && typeof result.error === "string" ? result.error : `Görüşme oluşturulamadı (HTTP ${response.status}).`;
      throw new UserFacingError(message);
    }
    if (!isRecord(result) || !isRecord(result.session) || typeof result.session.id !== "string" || !isRecord(result.transport) || result.transport.type !== "webrtc" || typeof result.transport.sdp !== "string") throw new UserFacingError("Sunucudan geçersiz bir GPT-Live WebRTC görüşme yanıtı geldi.");
    await peer.setRemoteDescription({ type: "answer", sdp: result.transport.sdp });
    assertOpen();
    this.scheduleOutputReadiness();
    return { sessionId: result.session.id };
  }

  private scheduleOutputReadiness(): void {
    if (this.closed || this.mediaReleased || this.outputReadyTimer) return;
    // play() may remain pending until the first remote audio frames arrive.
    // Never wait for play(), playing, canplay or track unmute to ask for speech:
    // that would deadlock a session whose server is waiting for our greeting.
    // A task boundary does let an immediate autoplay rejection arrive first.
    this.outputReadyTimer = setTimeout(() => {
      this.outputReadyTimer = null;
      this.publishOutputReadiness();
    }, 0);
  }

  private publishOutputReadiness(): void {
    const ready = !this.closed && !this.mediaReleased && !this.playbackBlocked &&
      Boolean(this.audio.srcObject) && this.peer?.connectionState === "connected" && this.channel?.readyState === "open";
    if (ready === this.outputReady) return;
    this.outputReady = ready;
    if (ready) this.callbacks.onPlaybackBlocked(false);
    this.callbacks.onAudioOutputReady(ready);
  }

  private waitForIce(peer: RTCPeerConnection, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.closed) return Promise.reject(abortError());
    if (peer.iceGatheringState === "complete") return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        peer.removeEventListener("icegatheringstatechange", onState);
        signal.removeEventListener("abort", onAbort);
      };
      const onState = () => { if (peer.iceGatheringState === "complete") { cleanup(); resolve(); } };
      const onAbort = () => { cleanup(); reject(abortError()); };
      const timer = setTimeout(() => { cleanup(); reject(new UserFacingError("WebRTC bağlantısı hazırlanırken zaman aşımına uğradı. Ağ bağlantınızı kontrol edip yeniden deneyin.")); }, 10_000);
      peer.addEventListener("icegatheringstatechange", onState);
      signal.addEventListener("abort", onAbort, { once: true });
      onState();
    });
  }

  send(command: LiveCommand): void {
    if (this.closed || this.channel?.readyState !== "open") throw new UserFacingError("Canlı görüşmenin veri kanalı açık değil.");
    this.channel.send(JSON.stringify(command));
  }

  releaseMedia(): void {
    this.mediaReleased = true;
    if (this.outputReadyTimer) clearTimeout(this.outputReadyTimer);
    this.outputReadyTimer = null;
    this.publishOutputReadiness();
    this.microphone?.getTracks().forEach((track) => track.stop());
    this.microphone = null;
    this.audio.pause();
    this.audio.srcObject = null;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.disconnectedTimer) clearTimeout(this.disconnectedTimer);
    this.disconnectedTimer = null;
    this.removeAbortListener?.();
    this.removeAbortListener = null;
    this.releaseMedia();
    this.channel?.close();
    this.peer?.close();
    this.channel = null;
    this.peer = null;
  }

  setMicrophoneMuted(muted: boolean): void {
    this.muted = muted;
    this.microphone?.getAudioTracks().forEach((track) => { track.enabled = !muted; });
  }

  setVolume(volume: number): void {
    this.volume = volume;
    this.audio.volume = volume;
  }

  async resumeAudio(): Promise<void> {
    if (!this.audio.srcObject || this.closed || this.mediaReleased) return;
    // A user-initiated retry can remove a prior autoplay block without waiting
    // for incoming media. If policy still blocks it, the rejection restores it.
    this.playbackBlocked = false;
    try {
      const playback = this.audio.play();
      this.scheduleOutputReadiness();
      await playback;
      if (!this.closed && !this.mediaReleased) this.callbacks.onPlaybackBlocked(false);
    } catch (error) {
      if (!this.closed && !this.mediaReleased) {
        this.playbackBlocked = true;
        this.callbacks.onPlaybackBlocked(true);
        this.publishOutputReadiness();
      }
      throw error;
    }
  }
}
