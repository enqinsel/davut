"use client";

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { Download, FolderOpen, Headphones, Pause, Play, RefreshCw, RotateCcw, RotateCw, Square, Trash2, Volume2, VolumeX } from "lucide-react";
import { sameRecordingIdentity, validArchiveRecording } from "@/lib/archive";
import type { PhoneRecording } from "@/lib/phone/recording-types";

const labels: Record<PhoneRecording["status"], string> = {
  requested: "Kayıt istendi; başlaması bekleniyor", "in-progress": "Ses kaydı alınıyor",
  processing: "Ses kaydı hazırlanıyor", completed: "Ses kaydı hazır", absent: "Ses kaydı oluşmadı",
  deleted: "Ses kaydı Twilio’dan silindi", error: "Ses kaydı durumu doğrulanamadı",
};
const money = new Intl.NumberFormat("tr-TR", { minimumFractionDigits: 4, maximumFractionDigits: 4 });

function mergeRecordings(current: PhoneRecording[], incoming: PhoneRecording[]): PhoneRecording[] {
  const result = new Map(current.map((item) => [item.sessionId, item]));
  for (const next of incoming) {
    const previous = result.get(next.sessionId);
    if (previous && (!sameRecordingIdentity(previous, next) || previous.updatedAt > next.updatedAt ||
      (previous.status === "deleted" && next.status !== "deleted"))) continue;
    result.set(next.sessionId, next);
  }
  return [...result.values()].sort((a, b) => b.createdAt - a.createdAt);
}

async function recordingRequest(body?: object) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch("/api/phone/recordings", {
      method: body ? "POST" : "GET", cache: "no-store", credentials: "same-origin", signal: controller.signal,
      ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(typeof data.error === "string" ? data.error : "Ses kaydı işlemi doğrulanamadı. Yeniden deneyin.");
    return data;
  } catch (error) {
    if (error instanceof Error && error.name !== "AbortError" && error.name !== "TypeError") throw error;
    throw new Error("Ses kaydı sunucusuna ulaşılamadı. Bağlantıyı kontrol edip yeniden deneyin.");
  } finally { window.clearTimeout(timeout); }
}

export function useRecordingLibrary() {
  const [recordings, setRecordings] = useState<PhoneRecording[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const alive = useRef(true);
  const listing = useRef<Promise<void> | null>(null);
  const pending = useRef(new Map<string, Promise<PhoneRecording>>());
  const reload = useCallback((): Promise<void> => {
    if (listing.current) return listing.current;
    setLoading(true);
    const work = (async () => {
      try {
        const result = await recordingRequest();
        if (!Array.isArray(result.recordings) || !result.recordings.every(validArchiveRecording)) throw new Error("Ses kaydı bilgileri doğrulanamadı.");
        if (alive.current) { setRecordings((current) => mergeRecordings(current, result.recordings)); setError(""); }
      } catch (error) {
        if (alive.current) setError(error instanceof Error ? error.message : "Ses kayıtları okunamadı.");
      } finally { listing.current = null; if (alive.current) setLoading(false); }
    })();
    listing.current = work;
    return work;
  }, []);
  const perform = useCallback(function performRecording(action: "refresh" | "stop" | "delete" | "open-folder", sessionId: string): Promise<PhoneRecording> {
    const existing = pending.current.get(sessionId);
    // Do not let a background refresh swallow an operator's stop/delete command.
    if (existing) return existing.catch(() => undefined).then(() => performRecording(action, sessionId));
    const work = (async () => {
      try {
        const result = await recordingRequest({ action, sessionId, ...(action === "delete" ? { confirmed: true } : {}) });
        if (!validArchiveRecording(result.recording) || result.recording.sessionId !== sessionId) throw new Error("Ses kaydının görüşme kimliği doğrulanamadı.");
        if (alive.current) setRecordings((current) => mergeRecordings(current, [result.recording]));
        return result.recording as PhoneRecording;
      } finally { pending.current.delete(sessionId); }
    })();
    pending.current.set(sessionId, work);
    return work;
  }, []);
  useEffect(() => {
    alive.current = true;
    queueMicrotask(() => { if (alive.current) void reload(); });
    const refresh = () => { if (document.visibilityState === "visible") void reload(); };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => { alive.current = false; window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, [reload]);
  return { recordings, error, loading, reload, perform };
}
export type RecordingLibrary = ReturnType<typeof useRecordingLibrary>;

function playerTime(seconds: number) {
  const whole = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return `${Math.floor(whole / 60).toString().padStart(2, "0")}:${(whole % 60).toString().padStart(2, "0")}`;
}

/** Native media events are the only source of playback progress and play state. */
function RecordingPlayer({ onAudioReady, src, durationHint, format, channels, onError }: {
  onAudioReady: (element: HTMLAudioElement | null) => void; src: string; durationHint: number | null;
  format: string; channels: number | null; onError: (message: string) => void;
}) {
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [mediaDuration, setMediaDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const audio = useRef<HTMLAudioElement>(null);
  const attachAudio = useCallback((element: HTMLAudioElement | null) => {
    audio.current = element;
    onAudioReady(element);
  }, [onAudioReady]);
  const duration = mediaDuration || durationHint || 0;
  const progress = duration > 0 ? Math.min(100, position / duration * 100) : 0;

  async function togglePlayback() {
    if (!audio.current) return;
    if (!audio.current.paused) { audio.current.pause(); return; }
    try { await audio.current.play(); }
    catch { onError("Ses kaydı başlatılamadı. Ses dosyasını ve telefon sunucusunu kontrol edip yeniden deneyin."); }
  }
  function seek(seconds: number) {
    const element = audio.current;
    if (!element || !Number.isFinite(element.duration)) return;
    element.currentTime = Math.max(0, Math.min(element.duration, seconds));
    // Keep the controlled slider in sync before the browser's change event;
    // waiting for timeupdate can restore the previous value during keyboard seek.
    setPosition(element.currentTime);
  }
  function readDuration() {
    if (audio.current && Number.isFinite(audio.current.duration)) setMediaDuration(audio.current.duration);
  }
  function readVolume() {
    if (audio.current) { setVolume(audio.current.volume); setMuted(audio.current.muted); }
  }
  function toggleMute() {
    const element = audio.current;
    if (!element) return;
    if (element.volume === 0) { element.volume = 0.5; element.muted = false; }
    else element.muted = !element.muted;
    readVolume();
  }
  function changeVolume(value: number) {
    const element = audio.current;
    if (element) { element.volume = value; element.muted = false; readVolume(); }
  }
  return <div className={`recording-player ${playing ? "is-playing" : ""}`}>
    <audio ref={attachAudio} className="recording-native-audio" controls preload="none" src={src} aria-label="Görüşmenin ses kaydı" aria-hidden="true" tabIndex={-1}
      onLoadedMetadata={readDuration} onDurationChange={readDuration}
      onTimeUpdate={(event) => setPosition(event.currentTarget.currentTime)}
      onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
      onVolumeChange={readVolume}
      onError={() => onError("Ses dosyası oynatılamadı veya dosya bulunamadı. Telefon sunucusunu kontrol edip kayıt durumunu yenileyin.")} />
    <div className="recording-player-main">
      <button type="button" className="recording-play" onClick={() => void togglePlayback()} aria-label={playing ? "Ses kaydını duraklat" : "Ses kaydını oynat"}>{playing ? <Pause size={22} fill="currentColor" aria-hidden="true" /> : <Play size={22} fill="currentColor" aria-hidden="true" />}</button>
      <div className="recording-player-description"><strong>{playing ? "Ses kaydı oynatılıyor" : "Görüşme kaydı"}</strong><span>{format.toUpperCase()}{channels !== null ? ` · ${channels} kanal` : ""}</span></div>
      <Headphones className="recording-player-icon" size={24} strokeWidth={1.4} aria-hidden="true" />
    </div>
    <div className="recording-timeline">
      <input type="range" className="recording-progress" aria-label="Ses kaydı konumu" aria-valuetext={`${playerTime(position)} / ${playerTime(duration)}`} min={0} max={duration || 1} step={0.1} value={Math.min(position, duration)} disabled={!mediaDuration} onChange={(event) => seek(Number(event.currentTarget.value))} style={{ "--recording-progress": `${progress}%` } as CSSProperties} />
      <div className="recording-player-time"><span>{playerTime(position)}</span><span>{duration > 0 ? playerTime(duration) : "Süre bekleniyor"}</span></div>
    </div>
    <div className="recording-player-bottom">
      <div className="recording-seek"><button type="button" className="text-button" onClick={() => seek((audio.current?.currentTime ?? 0) - 10)}><RotateCcw size={16} aria-hidden="true" />10 sn geri</button><button type="button" className="text-button" onClick={() => seek((audio.current?.currentTime ?? 0) + 10)}><RotateCw size={16} aria-hidden="true" />10 sn ileri</button></div>
      <div className="recording-volume"><button type="button" className="recording-icon-button" aria-label={muted || volume === 0 ? "Kayıt sesini aç" : "Kayıt sesini kapat"} aria-pressed={muted || volume === 0} onClick={toggleMute}>{muted || volume === 0 ? <VolumeX size={18} aria-hidden="true" /> : <Volume2 size={18} aria-hidden="true" />}</button><input type="range" aria-label="Kayıt ses düzeyi" min={0} max={1} step={0.05} value={muted ? 0 : volume} onChange={(event) => changeVolume(Number(event.currentTarget.value))} /></div>
    </div>
  </div>;
}

export function RecordingControls({ recording, library, live = false, onChange }: {
  recording?: PhoneRecording; library: RecordingLibrary; live?: boolean; onChange?: () => void;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [autoRefreshEnded, setAutoRefreshEnded] = useState(false);
  const audio = useRef<HTMLAudioElement>(null);
  const attachAudio = useCallback((element: HTMLAudioElement | null) => { audio.current = element; }, []);
  const selected = recording && library.recordings.find((item) => sameRecordingIdentity(recording, item) && item.updatedAt >= recording.updatedAt);
  const current = selected ?? recording;
  const sessionId = current?.sessionId;
  const status = current?.status;
  const perform = library.perform;
  const preparing = status === "requested" || status === "processing" || status === "in-progress";

  useEffect(() => {
    if (live || !sessionId || !preparing) return;
    let disposed = false;
    let timer: number | undefined;
    let attempts = 0;
    let running = false;
    const schedule = () => { if (!disposed && !timer && document.visibilityState === "visible" && attempts < 40) timer = window.setTimeout(refresh, 3000); };
    const refresh = async () => {
      timer = undefined;
      if (disposed || running || document.visibilityState !== "visible") return;
      running = true;
      attempts++;
      try { await perform("refresh", sessionId); if (!disposed) setError(""); }
      catch (error) { if (!disposed) setError(error instanceof Error ? error.message : "Kayıt durumu alınamadı."); }
      finally { running = false; if (!disposed && attempts >= 40) setAutoRefreshEnded(true); schedule(); }
    };
    const visibility = () => { if (timer) window.clearTimeout(timer); timer = undefined; schedule(); };
    schedule();
    document.addEventListener("visibilitychange", visibility);
    return () => { disposed = true; if (timer) window.clearTimeout(timer); document.removeEventListener("visibilitychange", visibility); };
  }, [sessionId, preparing, live, perform]);

  async function act(action: "refresh" | "stop" | "delete" | "open-folder") {
    if (!current || busy) return;
    if (action === "delete" && !window.confirm(current.storage === "local"
      ? "Bu görüşmenin Mac’te otomatik oluşturulan WAV ve MP3 ses dosyaları kalıcı olarak silinecek. Kayıt sürüyorsa önce durdurulacak. İndirilenler klasörüne aldığınız kopyalar ve yazılı döküm korunacak. Onaylıyor musunuz?"
      : "Bu görüşmenin eski ses kaydı Twilio’dan kalıcı olarak silinecek. Kayıt sürüyorsa önce durdurulacak. İndirdiğiniz kopyalar ve yazılı döküm korunacak. Onaylıyor musunuz?")) return;
    setBusy(true); setError("");
    if (action === "delete") audio.current?.pause();
    try { await library.perform(action, current.sessionId); onChange?.(); }
    catch (error) {
      const message = error instanceof Error ? error.message : "Ses kaydı işlemi tamamlanamadı.";
      setError(action === "stop" ? `Durdurma doğrulanamadı; ses kaydı sürebilir. Kaydın devam etmesini önlemek için Görüşmeyi Bitir düğmesini kullanın ve ardından kayıt durumunu kontrol edin. ${message}` : message);
    }
    finally { setBusy(false); }
  }
  async function downloadRecording() {
    if (!current || busy) return;
    setBusy(true); setError("");
    const abort = new AbortController();
    const timeout = window.setTimeout(() => abort.abort(), 30_000);
    const format = current.storage === "local" ? current.format : "mp3";
    const url = `/api/phone/recordings/media?sessionId=${encodeURIComponent(current.sessionId)}&channels=2&format=${format}&download=1`;
    try {
      // Check availability first, then leave the download itself to the browser's
      // normal download manager (including its chosen destination / Save As setting).
      const response = await fetch(url, { method: "HEAD", cache: "no-store", credentials: "same-origin", signal: abort.signal });
      if (!response.ok || !response.headers.get("content-type")?.startsWith("audio/")) throw new Error("download-unavailable");
      const link = document.createElement("a");
      // Content-Disposition on the authenticated response supplies the filename.
      link.href = url;
      document.body.appendChild(link); link.click(); link.remove();
    } catch { setError("Ses dosyası indirilemedi veya dosya bulunamadı. Kayıt durumunu yenileyip tekrar deneyin."); }
    finally { window.clearTimeout(timeout); setBusy(false); }
  }
  if (!current) return <p className="archive-notice">Ses kaydı yok.</p>;
  const local = current.storage === "local";
  const playable = current.status === "completed" && (local ? !!current.fileId && !!current.format : !!current.recordingSid);
  const mediaUrl = `/api/phone/recordings/media?sessionId=${encodeURIComponent(current.sessionId)}&channels=2${local ? `&format=${current.format}` : ""}`;
  const canStop = !current.stopped && ["requested", "in-progress", "error"].includes(current.status);
  const canDelete = !["deleted", "absent"].includes(current.status);
  return <section className={`recording-card ${live ? "live-recording" : ""}`} aria-label={live ? "Aktif telefon ses kaydı" : "Arşiv ses kaydı"}>
    <h3><Volume2 size={18} aria-hidden="true" /> {live ? "Ses kaydı" : "Telefon ses kaydı"}</h3>
    <p className={`recording-status ${current.status}`} role="status">{current.status === "deleted" && local ? "Ses kaydı Mac’ten silindi" : labels[current.status]}{current.stopped && current.status !== "deleted" ? " · Kayıt durduruldu" : ""}</p>
    {current.error && <p className="field-error" role="alert">{current.error}</p>}
    {current.partial && <p className="archive-notice">Kısmi kayıt: görüşme veya kayıt bağlantısı kesildi; yalnızca kurtarılan sesler bulunabilir.</p>}
    {current.warning && <p className="archive-notice" role="status">{current.warning}</p>}
    {local && current.format === "wav" && <p className="archive-notice">MP3 oluşturulamadı; WAV kaydı korundu. WAV biçiminde dinleyebilir ve indirebilirsiniz.</p>}
    {playable && <RecordingPlayer key={`${current.fileId ?? current.recordingSid}-${current.format ?? "mp3"}`} onAudioReady={attachAudio} src={mediaUrl} durationHint={current.durationSeconds} format={current.format ?? "mp3"} channels={current.channels} onError={setError} />}
    <div className="recording-actions">
      {playable && <button type="button" className="secondary-button" disabled={busy} onClick={() => void downloadRecording()}><Download size={15} aria-hidden="true" /> {local && current.format === "wav" ? "WAV İndir" : "MP3 İndir"}</button>}
      {current.status !== "deleted" && <button type="button" className="text-button" aria-label="Kayıt Durumunu Yenile" disabled={busy} onClick={() => void act("refresh")}><RefreshCw size={15} aria-hidden="true" /> Yenile</button>}
      {canStop && <button type="button" className="secondary-button" aria-label="Ses Kaydını Durdur" disabled={busy} onClick={() => void act("stop")}><Square size={15} aria-hidden="true" /> {live ? "Durdur" : "Ses Kaydını Durdur"}</button>}
      {canDelete && <button type="button" className="text-button danger-text" aria-label={canStop ? "Durdur ve Ses Kaydını Sil" : "Ses Kaydını Sil"} disabled={busy} onClick={() => void act("delete")}><Trash2 size={15} aria-hidden="true" /> {canStop ? "Durdur ve Sil" : "Kaydı Sil"}</button>}
    </div>
    {autoRefreshEnded && preparing && <p className="archive-notice">Kayıt hâlâ hazırlanıyor olabilir. Durumu düğmeyle yeniden kontrol edebilirsiniz.</p>}
    {error && <p className="field-error" role="alert">{error}</p>}
    <details className="recording-more">
      <summary>Kayıt ayrıntıları ve dosya işlemleri</summary>
      <p className="archive-notice">Süre: {current.durationSeconds === null ? "Henüz bildirilmedi" : `${Math.floor(current.durationSeconds / 60)} dk ${Math.floor(current.durationSeconds % 60)} sn`}{current.channels !== null && ` · ${current.channels} kanal`}</p>
      {local && <p className="archive-notice">Mac’te yerel kayıt · Documents/Davut/Kayitlar</p>}
      {!local && <p className="archive-notice">Eski Twilio kaydının tahmini ek maliyeti: {current.estimatedCostUsd == null ? "Hesaplanamadı; süre veya tarife bekleniyor" : `${money.format(current.estimatedCostUsd)} USD`}. Depolama ve vergiler hariçtir; fatura değildir.</p>}
      {local && <p className="archive-notice">Sol kanal görüşülen kişi, sağ kanal Davut. Davut kanalı, Twilio’ya gönderilen çıkıştan üretilir; hatta gerçekten duyulan sesle her koşulda birebir aynı olmayabilir. İndirilen kopya otomatik kayıt dosyasından bağımsızdır.</p>}
      {local && <button type="button" className="secondary-button" disabled={busy} onClick={() => void act("open-folder")}><FolderOpen size={15} aria-hidden="true" /> Mac’teki Kayıt Klasörünü Aç</button>}
    </details>
  </section>;
}
