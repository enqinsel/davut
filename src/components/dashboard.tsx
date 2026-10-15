"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  Archive, ArrowDown, ArrowRight, AudioLines, Check, ChevronDown, CircleHelp, Download,
  Clock3, Headphones, LockKeyhole, Mic, MicOff, Monitor, Phone,
  RefreshCw, Send, Settings2, ShieldCheck, Square, Terminal,
  Volume2, VolumeX, Waves, X, type LucideIcon,
} from "lucide-react";
import { LiveSessionController } from "@/lib/live/session-controller";
import { localErrorMessage } from "@/lib/live/error-messages";
import { createInitialState, MAX_COMMAND_BYTES, operatorCommandByteLength } from "@/lib/live/protocol";
import { groupTranscriptTurns } from "@/lib/live/transcript-turns";
import { ARCHIVE_STORAGE_KEY, archiveCostEstimate, archiveTotals, clearArchive, createArchiveRecord, deleteArchiveRecord, readArchive, saveArchiveRecord, archiveTwilioCostEstimate, updateArchiveRecordings, type ArchiveRecord } from "@/lib/archive";
import { ArchivePanel, downloadArchiveRecord } from "@/components/archive-panel";
import { RecordingControls, useRecordingLibrary } from "@/components/recording-ui";
import {
  DEFAULT_VOICE, LIVE_VOICES, type LiveVoice,
  MAX_MISSION_LENGTH, MAX_NAME_LENGTH, MAX_LIMIT_MINUTES,
  MIN_LIMIT_MINUTES, normalizeTurkishPhone, validatePhone, validateSessionSettings,
} from "@/lib/validation";

import { PhoneClientController, type PhoneClientSnapshot } from "@/lib/phone/client-controller";
import { PHONE_LIMIT_MINUTES } from "@/lib/phone/types";

type Config = {
  apiKeyConfigured: boolean;
  model: string;
  pricePerMinuteUsd: number | null;
  pricingSource: string;
  pricingVerifiedAt: string | null;
};

const statusLabels = {
  idle: "Hazır", connecting: "Bağlanıyor", live: "Görüşme sürüyor",
  ending: "Sonlandırılıyor", ended: "Görüşme sona erdi", error: "İşlem gerekiyor",
};

const commandStatusLabels = {
  pending: "Gönderiliyor", accepted: "Oturuma iletildi",
  unconfirmed: "Onay doğrulanamadı", error: "İletim başarısız",
};

const wholeNumberFormat = new Intl.NumberFormat("tr-TR");
const timePartFormat = new Intl.NumberFormat("tr-TR", { minimumIntegerDigits: 2, useGrouping: false });
const usageFormat = new Intl.NumberFormat("tr-TR", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const costFormat = new Intl.NumberFormat("tr-TR", { minimumFractionDigits: 4, maximumFractionDigits: 4 });
const rateFormat = new Intl.NumberFormat("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dateFormat = new Intl.DateTimeFormat("tr-TR", { dateStyle: "long", timeZone: "Europe/Istanbul" });
const commandTimeFormat = new Intl.DateTimeFormat("tr-TR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : dateFormat.format(date);
}

function formatTime(seconds: number) {
  const value = Math.max(0, Math.floor(seconds));
  return `${timePartFormat.format(Math.floor(value / 60))}:${timePartFormat.format(value % 60)}`;
}

function formatDuration(seconds: number) {
  const whole = Math.max(0, Math.floor(seconds));
  return `${wholeNumberFormat.format(Math.floor(whole / 60))} dk ${wholeNumberFormat.format(whole % 60)} sn`;
}

function Icon({ icon: Component, size = 18 }: { icon: LucideIcon; size?: number }) {
  return <Component size={size} strokeWidth={1.6} aria-hidden="true" />;
}

function TranscriptLane({ speaker, name, entries }: {
  speaker: "davut" | "interlocutor";
  name: string;
  entries: ReturnType<typeof createInitialState>["transcripts"];
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [showFollow, setShowFollow] = useState(false);
  // Live lanes follow each speaker independently during overlapping speech.
  // Archive/export group the full timeline to retain speaker changes in reading order.
  const relevant = useMemo(() => groupTranscriptTurns(entries.filter((entry) => entry.speaker === speaker)), [entries, speaker]);
  useEffect(() => {
    if (following.current && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [entries]);
  return <section className={`transcript-lane ${speaker}`} aria-label={`${name} konuşma dökümü`}>
    <div className="lane-header"><span className="speaker-avatar"><Icon icon={speaker === "davut" ? AudioLines : Mic} size={16} /></span><span>{name}<small>{speaker === "davut" ? "Yapay zekâ asistanı" : "Görüşülen kişi"}</small></span></div>
    <div className="lane-scroll" ref={scrollRef} role="log" aria-live="polite" aria-relevant="additions text" onScroll={() => {
      const el = scrollRef.current;
      if (!el) return;
      following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 70;
      setShowFollow(!following.current);
    }}>
      {relevant.length ? relevant.map((entry) => <div className="transcript-entry" key={entry.id}>
        <time>{formatTime(entry.startMs / 1000)}</time><p>{entry.text}</p>
      </div>) : <div className="lane-placeholder"><span className="placeholder-line" /><p>{speaker === "davut" ? "Davut’un söyledikleri burada görünecek." : "Söyledikleriniz burada görünecek."}</p><span>Canlı döküm · Türkçe</span></div>}
    </div>
    {showFollow && <button className="follow-button" onClick={() => { following.current = true; setShowFollow(false); if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight; }}><Icon icon={ArrowDown} size={12} /> Son konuşmaya git</button>}
  </section>;
}

export function Dashboard() {
  const audioRef = useRef<HTMLAudioElement>(null);
  const controller = useRef<LiveSessionController | null>(null);
  const [browserSession, setSession] = useState(createInitialState);
  const phoneController = useRef<PhoneClientController | null>(null);
  const [phoneState, setPhoneState] = useState<PhoneClientSnapshot>({ config: null, session: null, loading: true, actionPending: false, startUncertain: false, error: "" });
  const [mode, setMode] = useState<"browser" | "phone">("browser");
  const [phoneArchiveAck, setPhoneArchiveAck] = useState<string | null>(null);
  const phoneArchiveAttempt = useRef<string | null>(null);
  const startLocked = useRef(false);
  const [startPending, setStartPending] = useState(false);
  const session = phoneState.session ?? browserSession;
  const phoneMode = !!phoneState.session || mode === "phone";
  const [config, setConfig] = useState<Config | null>(null);
  const configRef = useRef<Config | null>(null);
  const [configError, setConfigError] = useState("");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [mission, setMission] = useState("");
  const [participantInformed, setParticipantInformed] = useState(false);
  const [recordAudio, setRecordAudio] = useState(false);
  const [recordingConsent, setRecordingConsent] = useState(false);
  const recordingLibrary = useRecordingLibrary();
  const reloadRecordings = recordingLibrary.reload;
  const [limit, setLimit] = useState("10");
  const [deviceId, setDeviceId] = useState("");
  const [voice, setVoice] = useState<LiveVoice>(DEFAULT_VOICE);
  const [instruction, setInstruction] = useState("");
  const [kind, setKind] = useState<"instructions" | "commentary">("commentary");
  const [formError, setFormError] = useState("");
  const [commandError, setCommandError] = useState("");
  const [now, setNow] = useState(0);
  const [activeName, setActiveName] = useState("");
  const [showSetup, setShowSetup] = useState(false);
  const [archives, setArchives] = useState<ArchiveRecord[]>([]);
  const [archiveError, setArchiveError] = useState("");
  const [archiveReady, setArchiveReady] = useState(false);
  const [archiveNotice, setArchiveNotice] = useState("");
  const [pendingArchive, setPendingArchive] = useState<ArchiveRecord | null>(null);
  const archiveAttempt = useRef<string | null>(null);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const instance = new LiveSessionController(audio);
    controller.current = instance;
    const unsubscribe = instance.subscribe(() => {
      const next = instance.getSnapshot();
      setSession(next);
      const completed = createArchiveRecord(next, configRef.current?.pricePerMinuteUsd ?? null);
      if (!completed || archiveAttempt.current === completed.id) return;
      archiveAttempt.current = completed.id;
      const result = saveArchiveRecord(completed);
      if (result.ok) {
        setArchives(result.records);
        setArchiveError("");
        setPendingArchive(null);
        setInstruction("");
        setCommandError("");
        setFormError("");
        setActiveName("");
        setNow(0);
        setArchiveNotice(`${completed.participantName} ile görüşme arşive kaydedildi. Yeni bir görüşmeye hazırsınız.`);
        instance.resetCompletedSession();
      } else {
        setPendingArchive(completed);
        setArchiveError(result.error);
        setArchiveNotice("");
      }
    });
    void instance.refreshAudioInputs();
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) window.location.reload(); };
    window.addEventListener("pageshow", onPageShow);
    return () => { window.removeEventListener("pageshow", onPageShow); unsubscribe(); instance.dispose(); controller.current = null; };
  }, []);

  useEffect(() => {
    const instance = new PhoneClientController();
    phoneController.current = instance;
    let previousPhoneId: string | null = null;
    const unsubscribe = instance.subscribe(() => {
      const next = instance.getSnapshot();
      setPhoneState(next);
      if (next.session) { setParticipantInformed(false); setRecordingConsent(false); setRecordAudio(false); }
      if (next.session) {
        setMode("phone");
        setActiveName(next.session.participantName);
        setVoice(next.session.voice);
        previousPhoneId = next.session.localSessionId;
      } else if (previousPhoneId) {
        previousPhoneId = null;
        setActiveName("");
        setNow(0);
      }
      const completed = next.session && createArchiveRecord(next.session, next.session.phone?.openAiPricePerMinuteUsd ?? null);
      if (!completed || phoneArchiveAttempt.current === completed.id) return;
      phoneArchiveAttempt.current = completed.id;
      const result = saveArchiveRecord(completed);
      if (!result.ok) {
        setPendingArchive(completed);
        setArchiveError(result.error);
        setArchiveNotice("");
        return;
      }
      setArchives(result.records);
      setArchiveError("");
      setPendingArchive(null);
      setInstruction("");
      setCommandError("");
      setFormError("");
      setArchiveNotice(`${completed.participantName} ile telefon görüşmesi arşive kaydedildi.`);
      setPhoneArchiveAck(completed.id);
      queueMicrotask(() => { void instance.acknowledgeArchive(completed.id).then(() => setPhoneArchiveAck(null)).catch(() => {}); });
    });
    const onVisibility = () => instance.setVisible(document.visibilityState === "visible");
    const onFocus = () => { if (document.visibilityState === "visible") void instance.refresh(); };
    onVisibility();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    instance.startPolling();
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onFocus);
      unsubscribe(); instance.dispose(); phoneController.current = null;
    };
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    fetch("/api/config", { signal: abort.signal, cache: "no-store" })
      .then(async (response) => { if (!response.ok) throw new Error("Yerel ayarlar okunamadı. Sunucunun çalıştığını kontrol edip sayfayı yenileyin."); return response.json() as Promise<Config>; })
      .then((value) => { configRef.current = value; setConfig(value); }).catch(() => { if (!abort.signal.aborted) setConfigError("Yerel ayarlar okunamadı. Sunucunun çalıştığını kontrol edip sayfayı yenileyin."); });
    return () => abort.abort();
  }, []);

  useEffect(() => {
    let active = true;
    const refresh = () => {
      if (!active) return;
      const result = readArchive();
      setArchives(result.records);
      setArchiveError(result.ok ? "" : result.error);
      setArchiveReady(true);
    };
    queueMicrotask(refresh);
    const onStorage = (event: StorageEvent) => { if (event.key === ARCHIVE_STORAGE_KEY || event.key === null) refresh(); };
    window.addEventListener("storage", onStorage);
    return () => { active = false; window.removeEventListener("storage", onStorage); };
  }, []);

  useEffect(() => {
    if (!recordingLibrary.recordings.length) return;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      const result = updateArchiveRecordings(recordingLibrary.recordings);
      if (result.ok) setArchives(result.records);
      else setArchiveError(result.error);
    });
    return () => { active = false; };
  }, [recordingLibrary.recordings]);

  useEffect(() => {
    if (archives.length) void reloadRecordings();
  }, [archives.length, reloadRecordings]);

  useEffect(() => {
    if (!pendingArchive && !phoneState.session && session.status !== "live" && session.status !== "ending") return;
    const protectUnsaved = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener("beforeunload", protectUnsaved);
    return () => window.removeEventListener("beforeunload", protectUnsaved);
  }, [pendingArchive, session.status, phoneState.session]);

  useEffect(() => {
    if (session.status !== "live" && session.status !== "ending") return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [session.status]);

  const busy = ["connecting", "live", "ending"].includes(session.status) || startPending;
  const startBlocked = busy || !!pendingArchive || !!phoneState.session || phoneState.actionPending || phoneState.startUncertain;
  const browserBusy = ["connecting", "live", "ending"].includes(browserSession.status);
  const phoneConfig = phoneState.config;
  const normalizedPhone = normalizeTurkishPhone(phone);

  useEffect(() => {
    if (!phoneMode || startBlocked || !/^\+905\d{9}$/.test(normalizedPhone)) return;
    // Recheck the local allowlist once after editing a complete number. Keep
    // healthy idle panels quiet and reuse the controller's single-flight GET.
    const timer = window.setTimeout(() => {
      if (document.visibilityState === "visible") void phoneController.current?.refresh();
    }, 300);
    return () => window.clearTimeout(timer);
  }, [normalizedPhone, phoneMode, startBlocked]);

  const effectiveLimit = phoneMode ? PHONE_LIMIT_MINUTES : Number(limit);
  const live = session.status === "live";
  const elapsed = session.startedAt ? Math.max(0, ((session.endedAt ?? (now || session.startedAt)) - session.startedAt) / 1000) : 0;
  const phoneError = phoneMode ? (!/^\+905\d{9}$/.test(normalizedPhone) ? "+90 5XX XXX XX XX biçiminde bir Türkiye cep telefonu numarası girin." : phoneConfig?.ready && !phoneConfig.allowedNumbers.includes(normalizedPhone) ? "Bu numara izin verilen test numaraları arasında değil." : null) : phone ? validatePhone(phone) : null;
  const byteCount = operatorCommandByteLength(instruction.trim(), kind);
  const validLimit = Number.isInteger(Number(limit)) && Number(limit) >= MIN_LIMIT_MINUTES && Number(limit) <= MAX_LIMIT_MINUTES;
  const currentRate = session.phone ? session.phone.openAiPricePerMinuteUsd : config?.pricePerMinuteUsd;
  const estimate = currentRate != null && session.usageSeconds != null ? (session.usageSeconds / 60) * currentRate : null;
  const hasCurrentSession = busy || session.localSessionId !== null;
  const latestArchive = !hasCurrentSession ? archives[0] : undefined;
  const displayedEstimate = latestArchive ? archiveCostEstimate(latestArchive) : estimate;
  const displayedUsage = latestArchive ? latestArchive.usageSeconds : session.usageSeconds;
  const displayedUsageConfirmed = latestArchive ? latestArchive.finalUsageConfirmed : session.finalUsageConfirmed;
  const totals = useMemo(() => archiveTotals(archives), [archives]);
  const phonePhaseLabels = { dialing: "Aranıyor", ringing: "Çalıyor", connected: "Bağlandı", speaking: "Görüşme sürüyor", ending: "Sonlandırılıyor", ended: "Sona erdi", error: "Arama başarısız" };
  const liveStatus = session.phone ? phonePhaseLabels[session.phone.phase] : session.greetingStatus === "output-observed" ? "Görüşme sürüyor" : "Bağlantı hazır";
  const sessionLabel = session.phone ? phonePhaseLabels[session.phone.phase] : live ? liveStatus : statusLabels[session.status];
  const twilioEstimate = latestArchive?.sessionType === "phone" ? archiveTwilioCostEstimate(latestArchive) : session.phone?.twilioEstimatedCostUsd ?? null;
  const showTwilioEstimate = session.sessionType === "phone" || latestArchive?.sessionType === "phone" || phoneMode;
  const greetingMessage = session.greetingError || (session.playbackBlocked
    ? session.greetingStatus === "output-observed" ? "Ses oynatılamıyor. Davut’un sesini etkinleştirin." : "Açılış için Davut’un sesini etkinleştirin."
    : session.greetingStatus === "waiting" ? "Açılış için ses çıkışının hazır olması bekleniyor."
    : session.greetingStatus === "sent" ? "Açılış önerisi iletildi; Davut’un yanıtı bekleniyor."
    : session.greetingStatus === "output-observed" ? "Davut’un yanıt dökümü alındı. Sesin duyulduğunu ve bilgilendirmenin yapıldığını dinleyerek doğrulayın."
    : "");
  const progress = validLimit ? Math.min(100, elapsed / (effectiveLimit * 60) * 100) : 0;
  const latestCommand = session.commands.at(-1);

  async function start(event: FormEvent) {
    event.preventDefault();
    setFormError("");
    if (startLocked.current || busy || phoneState.session || phoneState.actionPending || phoneState.startUncertain) return;
    if (pendingArchive) { setFormError("Önce tamamlanan görüşmeyi arşivleyin. Dökümünüz kaybolmaması için ekranda tutuluyor."); return; }
    const validation = validateSessionSettings({ name, phone, mission, limitMinutes: effectiveLimit, voice });
    if (!validation.ok) { setFormError(Object.values(validation.errors).filter(Boolean).join(" ")); return; }
    if (!config?.apiKeyConfigured) { setShowSetup(true); setFormError("Önce API anahtarınızı .env.local dosyasına ekleyin ve yerel sunucuyu yeniden başlatın."); return; }
    if (phoneMode) {
      if (phoneError) { setFormError(phoneError); return; }
      if (!phoneConfig?.ready || !phoneController.current) { setFormError("Telefon kurulumu hazır değil. Twilio ve ses sunucusu ayarlarını tamamlayın."); return; }
      if (browserBusy) { setFormError("Önce tarayıcı görüşmesini bitirin."); return; }
      if (recordAudio && (!participantInformed || !recordingConsent)) { setFormError("Ses kaydı için yapay zekâ görüşmesi, canlı döküm ve yerel ses kaydı hakkında önceden bilgilendirme ve açık izin onaylarını tamamlayın."); return; }
      const approved = window.confirm(`Ücretli telefon aramasını onaylıyor musunuz?\n\nKişi: ${validation.value.name}\nNumara: ${normalizedPhone}\nSes: ${voice}\nSüre sınırı: 2 dakika\nGörev: ${validation.value.mission}\nSes kaydı: ${recordAudio ? "Açık — önceden açık izin alındı; Mac’e kaydedilecek." : "Kapalı"}\nÖnceden bilgilendirme: ${participantInformed ? "Yapay zekâ görüşmesi ve canlı döküm için onay alındı; kısa doğal açılış yapılacak." : "Davut açılışta kısa bilgi verip devam etmek isteyip istemediğini soracak."}\n\nTwilio ve OpenAI ayrı ücretlendirilir. Tahminler kesin fatura değildir. Yalnızca izin verdiğiniz test numarası aranacaktır.`);
      if (!approved) return;
      startLocked.current = true;
      setStartPending(true);
      setArchiveNotice("");
      setCommandError("");
      try { await phoneController.current.start({ ...validation.value, phone: normalizedPhone, limitMinutes: PHONE_LIMIT_MINUTES, requestId: crypto.randomUUID(), confirmed: true, participantInformed, recordAudio, recordingConsent: recordAudio && recordingConsent }); }
      catch (error) { setFormError(localErrorMessage(error, "Telefon aramasının sonucu doğrulanamadı. Arama durumunu kontrol edin.")); }
      finally { startLocked.current = false; setStartPending(false); }
      return;
    }
    if (!controller.current) return;
    setActiveName(name.trim());
    setCommandError("");
    setArchiveNotice("");
    try { await controller.current.start({ ...validation.value, deviceId: deviceId || undefined }); }
    catch (error) { setFormError(localErrorMessage(error, "Görüşme başlatılamadı.")); }
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    setCommandError("");
    try {
      if (session.sessionType === "phone") await phoneController.current?.command(instruction.trim(), kind);
      else {
        if (!controller.current) return;
        controller.current.sendInstruction(instruction.trim(), kind);
      }
      setInstruction("");
    } catch (error) { setCommandError(localErrorMessage(error, "Yönlendirme gönderilemedi.")); }
  }

  async function endConversation() {
    if (session.sessionType === "phone") {
      try { await phoneController.current?.stop(); } catch (error) { setFormError(localErrorMessage(error, "Arama sonlandırılamadı. Tekrar deneyin.")); }
    } else controller.current?.stop("Görüşme operatör tarafından sonlandırıldı.");
  }

  async function retryPhoneArchiveAck() {
    if (!phoneArchiveAck) return;
    try { await phoneController.current?.acknowledgeArchive(phoneArchiveAck); setPhoneArchiveAck(null); }
    catch { /* The controller keeps the final snapshot and displays the failure. */ }
  }

  function retryArchive() {
    if (!pendingArchive) return;
    const result = saveArchiveRecord(pendingArchive);
    if (!result.ok) { setArchiveError(result.error); return; }
    setArchives(result.records);
    setArchiveError("");
    setArchiveNotice(`${pendingArchive.participantName} ile görüşme arşive kaydedildi. Yeni bir görüşmeye hazırsınız.`);
    setPendingArchive(null);
    setInstruction("");
    setCommandError("");
    setFormError("");
    setActiveName("");
    setNow(0);
    if (pendingArchive.sessionType === "phone") {
      const id = pendingArchive.id;
      setPhoneArchiveAck(id);
      void phoneController.current?.acknowledgeArchive(id).then(() => setPhoneArchiveAck(null)).catch(() => {});
    } else controller.current?.resetCompletedSession();
  }

  function refreshArchive() {
    const result = readArchive();
    setArchives(result.records);
    setArchiveError(result.ok ? "" : result.error);
    setArchiveReady(true);
  }

  function removeArchive(id: string) {
    if (archives.find((record) => record.id === id)?.sessionType === "phone" && !window.confirm("Bu görüşmenin yazılı dökümü yalnızca bu tarayıcıdan silinecek. Mac’teki veya eski Twilio ses kaydı silinmez; ses kaydını ayrı düğmeyle silebilirsiniz. Devam edilsin mi?")) return;
    const result = deleteArchiveRecord(id);
    if (!result.ok) { setArchiveError(result.error); return; }
    setArchives(result.records);
    setArchiveError("");
    setArchiveNotice("Görüşme arşivden silindi.");
  }

  function removeAllArchives() {
    if (!window.confirm("Bu tarayıcıdaki tüm yazılı görüşme dökümleri kalıcı olarak silinecek. Mac’teki ve eski Twilio ses kayıtları silinmez; bunları ayrı ayrı silebilirsiniz. Devam etmek istiyor musunuz?")) return;
    const result = clearArchive();
    if (!result.ok) { setArchiveError(result.error); return; }
    setArchives(result.records);
    setArchiveError("");
    setArchiveNotice("Görüşme arşivi temizlendi.");
  }

  return <div className="app-shell">
    <aside className="rail" aria-label="Panelde gezinme">
      <a href="#main" className="brand-mark" aria-label="Davut ana sayfa">d<span>·</span></a>
      <a href="#conversation" className="rail-link selected" aria-label="Görüşme"><Icon icon={AudioLines} size={21} /></a>
      <a href="#setup" className="rail-link" aria-label="Görüşme ayarları"><Icon icon={Settings2} size={20} /></a>
      <a href="#operator" className="rail-link" aria-label="Operatör yönlendirmesi"><Icon icon={Terminal} size={20} /></a>
      <a href="#archive" className="rail-link" aria-label="Görüşme arşivi"><Icon icon={Archive} size={20} /></a>
      <div className="rail-bottom"><span className="rail-rule" /><span className="local-avatar" title="Kişisel yerel çalışma alanı">B</span></div>
    </aside>

    <div className="workspace">
      <header className="topbar"><a className="wordmark" href="#main">davut<span>Kontrol Merkezi</span></a><div className="header-right"><span className="local-badge"><span /> Yerel çalışma alanı</span><span className="header-divider" /><button className="icon-button" aria-label="Kurulum yardımını göster" aria-expanded={showSetup || config?.apiKeyConfigured === false || !!configError} onClick={() => setShowSetup(!showSetup)}><Icon icon={CircleHelp} size={19} /></button></div></header>
      <main id="main">
        <div className="page-heading"><div><div className="eyebrow">Kişisel sesli asistanınız</div><h1>Bir sohbet başlatalım.</h1><p>Siz görevi belirleyin, Davut sohbete taşısın.</p></div><div className="model-tag"><span className="model-orbit"><Icon icon={Waves} size={18} /></span><span>GPT-Live<small>gpt-live-1 · Türkçe</small></span></div></div>

        {(showSetup || config?.apiKeyConfigured === false || configError) && <div className="setup-notice" role="status"><Icon icon={configError ? CircleHelp : LockKeyhole} size={20} /><div><strong>{configError || (config?.apiKeyConfigured ? "Yerel kurulumunuz" : "İlk görüşme için kurulumu tamamlayın")}</strong><p><code>.env.example</code> dosyasını <code>.env.local</code> adıyla kopyalayın, <code>OPENAI_API_KEY</code> değerini girin ve sunucuyu <code>npm run dev</code> ile yeniden başlatın. Bluetooth kulaklığınızı bağlayıp tarayıcıda mikrofon erişimine izin verin.</p><span>API anahtarınız yalnızca sunucuda tutulur. gpt-live-1 erişimi olan bir OpenAI projesi kullanın.</span></div>{config?.apiKeyConfigured && <button className="icon-button" onClick={() => setShowSetup(false)} aria-label="Kurulum yardımını kapat"><Icon icon={X} size={16} /></button>}</div>}

        <section className="session-strip" aria-label="Görüşme özeti">
          <div className="strip-status"><span className={`status-orb ${session.status}`}><Icon icon={AudioLines} size={24} /></span><div><span className="metric-label">Görüşme durumu</span><strong className="status-name">{sessionLabel}{live && <span className="live-dot" />}</strong></div></div>
          <div className="strip-metric"><span className="metric-label"><Icon icon={Clock3} size={12} /> Geçen süre</span><strong className="time-value">{formatTime(elapsed)}<span> / {formatTime((validLimit ? effectiveLimit : session.limitMinutes) * 60)}</span></strong><span className="time-progress"><i style={{ width: `${progress}%` }} /></span></div>
          <div className="strip-metric cost-metric"><span className="metric-label">Tahmini OpenAI maliyeti{latestArchive && <span className="last-session-label">Son görüşme</span>}</span>{displayedEstimate == null ? <strong className="cost-empty">{hasCurrentSession && displayedUsage == null ? "Kullanım verisi bekleniyor" : latestArchive || hasCurrentSession ? "Hesaplanamadı" : "Henüz görüşme yok"}</strong> : <strong>{costFormat.format(displayedEstimate)}<span> USD</span></strong>}<small>{displayedUsage == null ? latestArchive ? "Son görüşmede API kullanım verisi bildirilmedi." : hasCurrentSession ? "API verisi geldiğinde güncellenir." : "Görüşme sırasında API verisiyle hesaplanır." : `${usageFormat.format(displayedUsage)} sn bildirildi · ${displayedUsageConfirmed ? "son kullanım doğrulandı" : "son kullanım doğrulanmadı"}`}</small></div>
          <button className="end-button" disabled={!busy || (session.sessionType !== "phone" && session.status === "ending") || phoneState.actionPending} onClick={() => void endConversation()}><Icon icon={Square} size={12} /> Görüşmeyi Bitir</button>
        </section>

        {showTwilioEstimate && <section className="phone-cost-summary" aria-label="Telefon maliyeti"><div><span className="metric-label">Tahmini Twilio maliyeti {latestArchive?.sessionType === "phone" && <span className="last-session-label">Son görüşme</span>}</span><strong data-testid="twilio-estimate">{twilioEstimate == null ? "Hesaplanamadı" : `${costFormat.format(twilioEstimate)} USD`}</strong></div><p>Telefon ve Media Streams tarifeleri OpenAI’dan ayrıdır. {session.phone?.twilioUsageConfirmed || latestArchive?.phone?.twilioUsageConfirmed ? "Twilio’nun bildirdiği süre kullanıldı." : "Süre ve ücret tahminidir; son kullanım henüz doğrulanmamış olabilir."} Tarife eksikse ücret uydurulmaz; kesin fatura değildir.</p></section>}

        {session.sessionType === "phone" && session.phone?.recording && <RecordingControls key={session.localSessionId} recording={session.phone.recording} library={recordingLibrary} live onChange={() => { void phoneController.current?.refresh(); }} />}

        <section id="usage-summary" className="usage-summary" aria-labelledby="usage-summary-title">
          <div className="usage-summary-heading"><Icon icon={Archive} size={18} /><h2 id="usage-summary-title">Toplam Kullanım</h2><span>Yerel arşiv</span></div>
          {!archiveReady ? <p className="usage-summary-loading">Arşiv yükleniyor…</p> : archiveError && !archives.length ? <p className="usage-summary-loading">Arşive erişilemediği için toplam kullanım gösterilemiyor.</p> : <>
            <dl className="usage-summary-metrics"><div><dt>Arşivlenen görüşme</dt><dd data-testid="archive-count">{wholeNumberFormat.format(totals.conversationCount)} <span>görüşme</span></dd></div><div><dt>API’nin bildirdiği toplam süre</dt><dd data-testid="archive-usage">{totals.usageSeconds == null ? "Bildirilmedi" : formatDuration(totals.usageSeconds)}</dd></div><div><dt>Tahmini toplam OpenAI maliyeti</dt><dd data-testid="archive-cost">{totals.estimatedCostUsd == null ? "Hesaplanamadı" : <>{costFormat.format(totals.estimatedCostUsd)} <span>USD</span></>}</dd></div></dl>
            <p className="usage-summary-note" data-testid="archive-twilio-cost">Tahmini toplam Twilio: {totals.twilioEstimatedCostUsd == null ? "Hesaplanamadı" : `${costFormat.format(totals.twilioEstimatedCostUsd)} USD`}. {totals.missingTwilioCostCount > 0 && `${wholeNumberFormat.format(totals.missingTwilioCostCount)} telefon görüşmesinin ücreti hesaplanamadı. `}{totals.unconfirmedTwilioUsageCount > 0 && `${wholeNumberFormat.format(totals.unconfirmedTwilioUsageCount)} telefon görüşmesinin son süresi doğrulanmadı.`}</p>
            {(totals.missingUsageCount > 0 || totals.missingCostCount > 0 || totals.unconfirmedUsageCount > 0) && <p className="usage-summary-warning">{totals.missingUsageCount > 0 && `${wholeNumberFormat.format(totals.missingUsageCount)} görüşmenin API süresi eksik. `}{totals.missingCostCount > 0 && `${wholeNumberFormat.format(totals.missingCostCount)} görüşmenin maliyeti hesaplanamadı ve toplama katılmadı. `}{totals.unconfirmedUsageCount > 0 && `${wholeNumberFormat.format(totals.unconfirmedUsageCount)} görüşmede son kullanım doğrulanamadı; bildirilen son değerler kullanıldı.`}</p>}
          </>}
          <p className="usage-summary-note">Yalnızca bu tarayıcıda arşivlenen görüşmeler dâhildir; aktif görüşme henüz toplama eklenmez. Tahminler kayıtlı API süresi ve görüşmenin tarifesine dayanır, fatura veya OpenAI hesap bakiyesi değildir. Arşivlenmemiş geçmiş görüşmeler burada görünmez.</p>
        </section>

        {archiveNotice && <p className="archive-feedback" role="status"><Check size={16} aria-hidden="true" />{archiveNotice}</p>}
        {(phoneMode || phoneState.session || phoneState.startUncertain) && phoneState.error && <div className="phone-sync-warning" role="alert"><CircleHelp size={18} /><div><strong>Telefon bağlantısını kontrol edin</strong><p>{phoneState.error}</p><button className="secondary-button" type="button" disabled={phoneState.actionPending} onClick={() => void phoneController.current?.refresh()}>Durumu Yenile</button></div></div>}
        {phoneArchiveAck && <div className="phone-sync-warning" role="status"><Archive size={18} /><div><strong>Telefon dökümü bu tarayıcıda arşivlendi.</strong><p>Sunucudaki görüşme kaydı kapatılınca yeni arama açılabilir. Bu işlem yeni bir telefon araması başlatmaz.</p><button className="secondary-button" type="button" disabled={phoneState.actionPending} onClick={() => void retryPhoneArchiveAck()}>Arşiv Onayını Tekrar Gönder</button></div></div>}
        {pendingArchive && <div className="archive-save-warning" role="alert"><div><strong>Görüşme arşivlenemedi; dökümünüz hâlâ burada.</strong><p>{archiveError || "Yerel depolama kullanılamıyor."} Yeniden deneyin veya önce metni indirin. Arşivleme tamamlanmadan yeni görüşme başlatılmaz; bu sayfayı kapatmayın.</p></div><div><button type="button" className="secondary-button" onClick={retryArchive}><RefreshCw size={15} aria-hidden="true" /> Arşivlemeyi Tekrar Dene</button><button type="button" className="secondary-button" onClick={() => downloadArchiveRecord(pendingArchive)}><Download size={15} aria-hidden="true" /> Dökümü İndir</button></div></div>}

        <div className="dashboard-grid">
          <div className="setup-column">
            <section className="panel setup-panel" id="setup"><div className="panel-heading"><h2><span className="section-number">01</span> Görevi Belirle</h2><Icon icon={Settings2} size={17} /></div>
              <form onSubmit={start} autoComplete="off" noValidate>
                <div className="mode-tabs" aria-label="Görüşme türü"><button type="button" className={`mode-tab ${!phoneMode ? "active" : ""}`} aria-pressed={!phoneMode} disabled={startBlocked} onClick={() => { setMode("browser"); setFormError(""); }}><Icon icon={Monitor} size={15} /> Tarayıcı</button><button type="button" className={`mode-tab ${phoneMode ? "active" : ""}`} aria-pressed={phoneMode} disabled={startBlocked} onClick={() => { setMode("phone"); setFormError(""); void phoneController.current?.refresh(); }}><Icon icon={Phone} size={14} /> Telefon</button></div>
                <div className="form-field"><label htmlFor="person-name">Davut kiminle konuşacak?</label><input id="person-name" autoComplete="off" placeholder="Görüşülecek kişinin adı" value={name} onChange={(e) => setName(e.target.value)} maxLength={MAX_NAME_LENGTH} disabled={busy} required /></div>
                <div className="form-field"><label htmlFor="phone">Telefon numarası <span>{phoneMode ? "İzinli test numarası" : "Tarayıcıda isteğe bağlı"}</span></label><div className="input-icon"><Phone size={15} /><input id="phone" type="tel" autoComplete="off" placeholder="+90 5XX XXX XX XX" value={phone} onChange={(e) => setPhone(e.target.value)} disabled={busy} maxLength={24} aria-invalid={!!phoneError} aria-describedby="phone-hint" /></div><small id="phone-hint" className={phoneError ? "field-error" : "field-hint"}>{phoneError || (phoneMode ? "Yalnızca önceden izin verilen Türkiye cep telefonu numaraları aranabilir." : "Telefon araması için +90 ile başlayan cep telefonu numarası girin.")}</small></div>
                <div className="form-field mission-field"><label htmlFor="mission">Başlangıç görevi<span>{wholeNumberFormat.format(mission.length)}/{wholeNumberFormat.format(MAX_MISSION_LENGTH)}</span></label><textarea id="mission" placeholder="Örneğin: Beni samimi bir şekilde karşıla. Günümün nasıl geçtiğini sor ve hafta sonu planlarımız hakkında sohbet et." value={mission} onChange={(e) => setMission(e.target.value)} maxLength={MAX_MISSION_LENGTH} disabled={busy} required /><small className="field-hint">Davut’a amacınızı, önemli ayrıntıları ve istediğiniz üslubu anlatın.</small></div>
                <div className="form-field voice-field"><label htmlFor="voice">Davut’un Sesi</label><select id="voice" value={voice} disabled={busy} onChange={(event) => setVoice(event.target.value as LiveVoice)}>{LIVE_VOICES.map((option) => <option key={option} value={option}>{option}</option>)}</select><small className="field-hint">Ses yeni görüşmede uygulanır. Türkçe konuşma biçimi sese göre değişebilir.</small></div>
                <div className="limit-row"><label htmlFor="limit"><Icon icon={Clock3} size={15} /> Görüşme süresi sınırı</label><div><input id="limit" type="number" min={MIN_LIMIT_MINUTES} max={MAX_LIMIT_MINUTES} step="1" value={phoneMode ? PHONE_LIMIT_MINUTES : limit} aria-invalid={!validLimit} disabled={phoneMode || session.status === "ending"} onChange={(e) => {
                  setLimit(e.target.value);
                  const value = Number(e.target.value);
                  if (Number.isInteger(value) && value >= MIN_LIMIT_MINUTES && value <= MAX_LIMIT_MINUTES) controller.current?.setLimitMinutes(value);
                }} /><span>dk</span></div></div>
                {phoneMode && <><p className="field-hint phone-limit-note">Telefon görüşmeleri sunucuda en fazla 2 dakika sürer. Mac mikrofonu kullanılmaz.</p>
                  <div className="recording-options">
                    <label className="recording-checkbox"><input id="participant-informed" type="checkbox" checked={participantInformed} disabled={startBlocked} onChange={(event) => { setParticipantInformed(event.target.checked); if (!event.target.checked) setRecordingConsent(false); }} /> Karşı taraf yapay zekâ ile görüşeceğini ve canlı yazılı döküm tutulacağını önceden biliyor; kabul etti.</label>
                    <p className="field-hint">Onaylı kişilerle kısa, doğal bir açılış yapılır. Bu onay yoksa Davut kısa bilgi verip konuşmaya devam etmek için izin ister.</p>
                    <label className="recording-checkbox consent-checkbox"><input id="record-audio" type="checkbox" checked={recordAudio} disabled={startBlocked} onChange={(event) => { setRecordAudio(event.target.checked); setRecordingConsent(false); }} /> Ses kaydı al</label>
                    <p className="field-hint">Yalnızca telefon görüşmesinde çalışır. Kayıt Mac’inizde Documents/Davut/Kayitlar klasörüne otomatik kaydedilir. Yeni kayıtlarda Twilio Recording kullanılmaz.</p>
                    {recordAudio && <>
                      <label className="recording-checkbox consent-checkbox"><input id="recording-consent" type="checkbox" checked={recordingConsent} disabled={startBlocked || !participantInformed} onChange={(event) => setRecordingConsent(event.target.checked)} /> Görüşülecek kişiyi sesin Mac’te kaydedileceği konusunda önceden bilgilendirdim ve açık kayıt iznini aldım.</label>
                      <p className="field-hint">İki onay da verilmeden ses kaydı başlatılmaz. İzin geri çekilirse kayıt kontrollerinden hemen durdurup silebilirsiniz.</p>
                      <p className="field-hint">Yerel kayıt için Twilio Recording ücreti oluşmaz. Normal Twilio arama, Media Streams ve OpenAI ücretleri devam eder.</p>
                    </>}
                  </div>
                </>}
                {!validLimit && <p className="field-error">1–60 dakika arasında bir tam sayı girin.</p>}
                {formError && <p className="error-message" role="alert">{formError}</p>}
                {!phoneMode ? <><button className="primary-button" type="submit" disabled={startBlocked || phoneState.loading || !config || !validLimit}><Icon icon={live ? AudioLines : Monitor} size={17} />{session.status === "connecting" ? "Bağlanıyor…" : live ? liveStatus : "Tarayıcıda Test Et"}<Icon icon={ArrowRight} size={17} /></button><button className="phone-button" type="button" disabled={startBlocked || phoneState.loading} onClick={() => { setMode("phone"); void phoneController.current?.refresh(); }}><Icon icon={Phone} size={15} /> Telefonla Ara <span>Twilio</span></button></> : <button className="primary-button phone-start-button" type="submit" disabled={startBlocked || phoneState.loading || !phoneConfig?.ready || !!phoneError || !config?.apiKeyConfigured || (recordAudio && (!participantInformed || !recordingConsent))}><Icon icon={Phone} size={17} />{startPending ? "Arama başlatılıyor…" : "Telefonla Ara"}<Icon icon={ArrowRight} size={17} /></button>}
                <p id="phone-integration-note" className="integration-note"><span />{phoneState.loading ? "Telefon ayarları kontrol ediliyor" : phoneConfig?.ready ? "Twilio ayarları hazır · arama öncesinde onay istenir" : "Twilio kurulumu gerekli"}</p>
                {phoneMode && <div className="phone-setup-note">
                  <strong>{phoneConfig?.ready ? "Twilio ayarları hazır" : "Telefon bağlantısını hazırlayın"}</strong>
                  {!phoneConfig?.ready && <p>{!phoneConfig?.bridgeAvailable ? "Ses sunucusunu npm run phone:server ile başlatın. " : ""}{phoneConfig?.missing.length ? `Eksik ayarlar: ${phoneConfig.missing.join(", ")}.` : "Twilio ayarlarını ve ngrok adresini .env.local dosyasında tamamlayın."}</p>}
                  {phoneConfig?.ready && <p>Hesap ve tünel erişimi aramada doğrulanır.</p>}
                  {phoneConfig?.fromNumber && <p>Arayan numara: <b>{phoneConfig.fromNumber}</b></p>}
                  {!busy && !phoneState.session && <>
                    <p>İzinli numaraları .env.local dosyasına kaydedin. Numara alanını değiştirdiğinizde veya ayarları yenilediğinizde güncel liste okunur; sunucuyu yeniden başlatmanız gerekmez.</p>
                    <button className="secondary-button" type="button" disabled={phoneState.loading || phoneState.actionPending} onClick={() => void phoneController.current?.refresh()}><Icon icon={RefreshCw} size={15} /> Telefon ayarlarını yenile</button>
                  </>}
                  <p>Paneli kapatmak aramayı sonlandırmaz. Sunucu 2 dakika sınırını uygular. Döküm, panel açıkken görüşme sonunda bu tarayıcıya kaydedilir. Paneli yeniden açarsanız aynı ses sunucusu çalıştığı sürece son görüşme en fazla 1 saat kurtarılabilir; sunucu kapanırsa arşivlenmemiş döküm kaybolur.</p>
                </div>}
              </form>
            </section>

            {!phoneMode ? <section className="panel audio-panel"><div className="panel-heading"><h2><Icon icon={Headphones} size={17} /> Ses Ayarları</h2><button className="icon-button" disabled={session.devicesLoading || busy} onClick={() => void controller.current?.refreshAudioInputs(true)} aria-label="Mikrofonu kontrol et ve cihazları yenile" title="Mikrofon izni iste ve bağlı cihazları bul"><Icon icon={RefreshCw} size={14} /></button></div>
              <label className="mini-label" htmlFor="microphone">Mikrofon girişi</label><div className="select-wrap"><Mic size={14} /><select id="microphone" value={deviceId} disabled={busy} onChange={(e) => setDeviceId(e.target.value)}><option value="">Sistemin varsayılan mikrofonu</option>{session.audioInputs.filter((device) => device.deviceId && device.deviceId !== "default").map((device, index) => <option key={device.deviceId} value={device.deviceId}>{device.label || `Mikrofon ${index + 1}`}</option>)}</select><ChevronDown size={12} /></div>
              {session.microphoneError ? <p className="field-error" role="status">{session.microphoneError}</p> : <p className="device-note">{session.devicesLoading ? "Ses girişleri kontrol ediliyor…" : session.audioInputs.length ? `${wholeNumberFormat.format(session.audioInputs.length)} ses girişi bulundu. Bluetooth kulaklık kullanabilirsiniz.` : "Mikrofonlu kulaklığınızı bağlayın, ardından cihazları yenileyin."}</p>}
              <div className="output-row"><button className="icon-button" aria-label={session.volume === 0 ? "Hoparlörün sesini aç" : "Hoparlörün sesini kapat"} onClick={() => controller.current?.setVolume(session.volume === 0 ? 0.8 : 0)}><Icon icon={session.volume === 0 ? VolumeX : Volume2} size={17} /></button><label className="sr-only" htmlFor="volume">Hoparlör ses düzeyi</label><input id="volume" type="range" min="0" max="1" step="0.01" value={session.volume} onChange={(e) => controller.current?.setVolume(Number(e.target.value))} /><span>%{Math.round(session.volume * 100)}</span></div><p className="output-hint">Ses, macOS veya tarayıcıda seçili çıkış cihazından oynatılır.</p>
              <button className={`mic-button ${session.micMuted ? "muted" : ""}`} disabled={!live} onClick={() => controller.current?.setMicrophoneMuted(!session.micMuted)}><Icon icon={session.micMuted ? MicOff : Mic} size={14} />{session.micMuted ? "Mikrofonu aç" : "Mikrofonu kapat"}</button>
              {session.playbackBlocked && <button className="playback-button" onClick={() => void controller.current?.resumeAudio()}>Davut’un sesini etkinleştir <Volume2 size={14} /></button>}
            </section> : <section className="panel phone-audio-panel"><div className="panel-heading"><h2><Icon icon={Phone} size={17} /> Telefon Sesi</h2></div><p>Ses, karşı tarafın telefonu ile Davut arasında taşınır. Mac mikrofonu, Bluetooth kulaklık ve tarayıcı hoparlörü kullanılmaz.</p><p>Konuşmayı canlı dökümden takip edebilir, öneri gönderebilir ve Görüşmeyi Bitir düğmesiyle aramayı kapatabilirsiniz.</p></section>}
          </div>

          <div className="conversation-column">
            <section className="panel conversation-panel" id="conversation"><div className="panel-heading"><h2><span className="section-number">02</span> Canlı Görüşme</h2><span className={`transcription-badge ${live && session.transcripts.length > 0 ? "active" : ""}`}><span /> {live ? session.transcripts.length > 0 ? "Yazıya aktarılıyor" : "Döküm hazır" : "Canlı döküm"}</span></div>
              <div className="conversation-info"><span><Icon icon={ShieldCheck} size={13} /> Döküm bu tarayıcıda arşivlenir · {session.phone?.recording && !["deleted", "absent"].includes(session.phone.recording.status) ? "Ses kaydı durumu aşağıda" : "Ses kaydı yok"}</span><span>Türkçe <span className="tiny-dot">·</span> Eş zamanlı konuşma</span></div>
              <div className="transcript-grid"><TranscriptLane key={`${session.localSessionId ?? "ready"}-davut`} speaker="davut" name="Davut" entries={session.transcripts} /><TranscriptLane key={`${session.localSessionId ?? "ready"}-interlocutor`} speaker="interlocutor" name={activeName || "Görüşülen kişi"} entries={session.transcripts} /></div>
              <div className="conversation-status" role="status"><span className={`connection-light ${session.status}`} /><p>{phoneMode && !phoneState.session ? "İzinli test numarasını seçip onayladığınızda telefon araması başlar." : session.message || "Davut’u dinlemek ve konuşmayı buradan takip etmek için tarayıcı testini başlatın."}</p>{live && <span className="session-live-label">Bağlı</span>}</div>
              {live && greetingMessage && <p className={`greeting-status${session.greetingError ? " greeting-error" : ""}`} role={session.greetingError ? "alert" : "status"}>{greetingMessage}</p>}
              {session.error && <div className="session-error" role="alert"><CircleHelp size={16} /><span>{session.error}</span></div>}
            </section>

            <section className="panel operator-panel" id="operator"><div className="panel-heading"><h2><span className="section-number">03</span> Davut’u Yönlendir</h2><span className="operator-tag"><LockKeyhole size={11} /> Yalnızca operatör</span></div>
              <form onSubmit={send}><div className="operator-topline"><label htmlFor="instruction">Davut’a yol gösterin.</label><select aria-label="Yönlendirme türü" value={kind} onChange={(e) => setKind(e.target.value as "instructions" | "commentary")}><option value="commentary">Konuşma Önerisi</option><option value="instructions">Gizli Talimat</option></select></div>
                <div className="instruction-box"><textarea id="instruction" value={instruction} onChange={(e) => setInstruction(e.target.value)} placeholder={kind === "instructions" ? "Örneğin: Daha sakin ve kısa yanıtlar ver." : "Örneğin: Karşı tarafa hangi takımı tuttuğunu sor. Ardından basketbol konusunu aç."} aria-describedby="instruction-hint" /><button type="submit" className="send-button" disabled={!live || phoneState.actionPending || !instruction.trim() || byteCount > MAX_COMMAND_BYTES}><Icon icon={Send} size={15} /> Gönder</button></div>
                <div className="instruction-meta"><p id="instruction-hint">{kind === "instructions" ? "Konuşma davranışını değiştirebilir ve Davut’un sözünü kesebilir. Üslup veya davranış için gizli bir talimat verin; doğal sohbet yönlendirmelerinde Konuşma Önerisi’ni kullanın." : "İçerik, soru, görev veya yeni bir konu önerin. Mesajınız operatör yönlendirmesidir; karşıdaki kişinin sözü sayılmaz. Davut’un uygun konuşma fırsatında doğal biçimde kullanması istenir; iletim, sesli uygulamayı garanti etmez."}</p><span className={byteCount > MAX_COMMAND_BYTES ? "field-error" : ""}>{wholeNumberFormat.format(byteCount)}/{wholeNumberFormat.format(MAX_COMMAND_BYTES)} bayt · görev çerçevesi dâhil</span></div>
                {commandError && <p className="field-error" role="alert">{commandError}</p>}
              </form>
              <div className="command-status" role="status"><span className={`command-indicator ${latestCommand?.status || "idle"}`}><Icon icon={latestCommand?.status === "accepted" ? Check : Terminal} size={13} /></span><span>{latestCommand ? `${latestCommand.kind === "commentary" ? "Öneri" : "Talimat"} · ${commandStatusLabels[latestCommand.status]}${latestCommand.status === "accepted" ? "; konuşmada uygulanıp uygulanmadığını dinleyerek doğrulayın." : ""}` : "Görüşme başladığında talimat gönderebilirsiniz."}{session.sessionType === "phone" && latestCommand?.message && <span className="mt-1 block" data-testid="phone-command-detail">{latestCommand.message}</span>}</span></div>
              {session.commands.length > 0 && <details className="event-details"><summary>Yönlendirme geçmişi <span>{wholeNumberFormat.format(session.commands.length)} işlem</span></summary><div className="command-log">{session.commands.toReversed().map((command) => <div key={command.id}><div className="command-log-heading"><span className={`command-pill ${command.status}`}>{commandStatusLabels[command.status]}</span><time dateTime={new Date(command.createdAt).toISOString()}>{commandTimeFormat.format(command.createdAt)}</time></div><span className="command-kind">{command.source === "disclosure" ? "Açılış bilgilendirmesi" : command.kind === "instructions" ? "Gizli Talimat" : "Konuşma Önerisi"}</span><p>{command.content}</p>{command.message && <small>{command.message}</small>}<details className="technical-details"><summary>Teknik ayrıntılar</summary><code>{command.id}</code></details></div>)}</div></details>}
            </section>

            <div className="trust-note"><ShieldCheck size={15} /><p>Ses kaydı yalnızca yapay zekâ görüşmesi, canlı döküm ve yerel ses kaydı için önceden bilgilendirme ve açık izin doğrulandığında açılır. Katılımcı istemezse kaydı durdurup silin. Döküm tutulmasını istemiyorsa görüşmeyi bitirip yerel dökümü silin. Yönlendirmenin iletilmesi, konuşmada uygulandığı anlamına gelmez.</p></div>
          </div>
          <ArchivePanel library={recordingLibrary} activeSessionId={phoneState.session?.localSessionId ?? null} records={archives} error={archiveError} ready={archiveReady} onRefresh={refreshArchive} onDelete={removeArchive} onClear={removeAllArchives} />
        </div>

        <footer className="workspace-footer"><div><span className={`footer-dot ${config?.apiKeyConfigured ? "configured" : ""}`} />{config == null ? (configError ? "Ayarlara erişilemiyor" : "Ayarlar kontrol ediliyor") : config.apiKeyConfigured ? "API anahtarı tanımlı · erişim bağlanırken kontrol edilir" : "API anahtarı tanımlı değil"}<span className="footer-separator">/</span><span>Tarayıcı ve Twilio telefon görüşmesi</span></div><details><summary>Kullanım ve gizlilik <ChevronDown size={11} /></summary><p>{config?.pricePerMinuteUsd != null ? `Tahmini ses maliyeti, dakikada ${rateFormat.format(config.pricePerMinuteUsd)} USD ve API’nin bildirdiği süre üzerinden hesaplanır. ` : "Fiyat bilgisi alınamıyor. Kesin ücret gösterilmez. "}WebRTC bağlantısı kurulurken en az 15 saniye ücretlendirilir; bu süre, devam eden görüşmenin kullanımına sayılır. Başarısız bağlantı girişimleri de ücretlendirilebilir. Tahminler fatura tutarı değildir. {config?.pricingVerifiedAt ? `Birim fiyat ${formatDate(config.pricingVerifiedAt)} tarihinde kontrol edildi. ` : "Yerel olarak belirlenen fiyat doğrulanmadı. "}<a href={config?.pricingSource || "https://developers.openai.com/api/docs/models/gpt-live-1"} target="_blank" rel="noreferrer">Fiyatlandırma ↗</a><br />Ses ve görüşme bağlamı OpenAI’a iletilir. Tarayıcı görüşmelerinde ses kaydı alınmaz. Telefon görüşmesinde yalnızca seçilip önceden izin doğrulandığında Mac’te ses kaydı tutulur. Eski Twilio kayıtları korunur. Tamamlanan görüşmelerin dökümleri yalnızca bu tarayıcının yerel depolamasında kalıcı olarak saklanır; sunucuda yazılı döküm arşivi tutulmaz. Telefon ses kayıtlarının kimlikleri ve durum bilgileri, yeniden açıldığında bulunabilmesi için yerel sunucuda saklanır; yeni ses dosyaları Mac’te kalır, eski Twilio kayıtları yerinde korunur. Aynı tarayıcı profilini kullanan kişiler arşive erişebilir. Tarayıcı verilerini temizlemek arşivi silebilir. Arşivden kayıtları silebilir veya metin olarak indirebilirsiniz. Devam eden, henüz arşivlenmemiş bir görüşme sayfa yenilendiğinde kaybolabilir. OpenAI’ın veri politikaları geçerlidir. Sunucuyu yalnızca localhost üzerinde çalıştırın. Telefon sesleri Twilio ve OpenAI üzerinden iletilir. Paneli kapatmak telefon aramasını sonlandırmaz; sunucu 2 dakika sınırını uygular. Telefon dökümü panel geri açıldığında, aynı ses sunucusu çalışıyorsa en fazla 1 saat içinde kurtarılabilir. Sunucu kapanırsa arşivlenmemiş telefon dökümü kaybolur. Ses kaydı seçildiyse panel kapalı olsa da yerel telefon sunucusu çalışırken kayıt sürer. Sunucu kesilirse kurtarılabilen kısmi kayıt korunur; tamamlanmış yerel dosyalar yeniden başlatmada bulunabilir. Ses dosyasını silmek için arşivdeki ayrı ses kaydı silme düğmesini kullanın.</p></details></footer>
      </main>
    </div>
    <audio ref={audioRef} autoPlay playsInline className="sr-only" aria-label="Davut ses çıkışı" />
  </div>;
}
