"use client";

import { useEffect, useState } from "react";
import { Archive, ChevronDown, ChevronRight, Download, FileText, Monitor, Phone, RefreshCw, Trash2 } from "lucide-react";
import { archiveCostEstimate, archiveTwilioCostEstimate, archiveFileName, transcriptToText, sameRecordingIdentity, type ArchiveRecord } from "@/lib/archive";
import { RecordingControls, type RecordingLibrary } from "@/components/recording-ui";
import { groupTranscriptTurns } from "@/lib/live/transcript-turns";

const archiveDate = new Intl.DateTimeFormat("tr-TR", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
const exactDate = new Intl.DateTimeFormat("tr-TR", { dateStyle: "long", timeStyle: "medium" });
const decimal = new Intl.NumberFormat("tr-TR", { maximumFractionDigits: 1 });
const cost = new Intl.NumberFormat("tr-TR", { minimumFractionDigits: 4, maximumFractionDigits: 4 });

function duration(seconds: number) {
  const whole = Math.max(0, Math.floor(seconds));
  return whole < 60 ? `${whole} sn` : `${Math.floor(whole / 60)} dk ${whole % 60} sn`;
}

function offset(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60).toString().padStart(2, "0")}:${(seconds % 60).toString().padStart(2, "0")}`;
}

export function downloadArchiveRecord(record: ArchiveRecord) {
  const url = URL.createObjectURL(new Blob([transcriptToText(record)], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = archiveFileName(record);
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ArchivePanel({ records, error, ready, onRefresh, onDelete, onClear, library, activeSessionId }: {
  library: RecordingLibrary;
  activeSessionId: string | null;
  records: ArchiveRecord[];
  error: string;
  ready: boolean;
  onRefresh: () => void;
  onDelete: (id: string) => void;
  onClear: () => void;
}) {
  const [open, setOpen] = useState(true);
  const [selectedRecoveryId, setSelectedRecoveryId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const unmatched = library.recordings.filter((item) => item.sessionId !== activeSessionId && !records.some((record) => record.id === item.sessionId && record.phone?.recording && sameRecordingIdentity(record.phone.recording, item)));
  const selected = records.find((record) => record.id === selectedId);
  // Use the same chronological, speaker-aware paragraphs as the plain-text export.
  const paragraphs = selected ? groupTranscriptTurns(selected.transcripts) : [];
  const selectedEstimate = selected ? archiveCostEstimate(selected) : null;
  const selectedTwilioEstimate = selected ? archiveTwilioCostEstimate(selected) : null;

  useEffect(() => {
    const query = window.matchMedia("(min-width: 1280px)");
    const update = () => setOpen(query.matches);
    // Match the server's initial markup, then adapt this disclosure to the viewport.
    queueMicrotask(update);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  return <details id="archive" className="panel archive-panel" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="panel-heading archive-heading"><h2><Archive size={18} aria-hidden="true" /> Görüşme Arşivi</h2><span className="archive-count">{records.length}<ChevronDown size={16} aria-hidden="true" /></span></summary>
    <div className="archive-body">
      <div className="archive-tools"><button type="button" className="text-button" onClick={() => { onRefresh(); void library.reload(); }}><RefreshCw size={15} aria-hidden="true" /> Yenile</button><button type="button" className="text-button danger-text" disabled={!records.length && !error} onClick={onClear}><Trash2 size={15} aria-hidden="true" /> Tüm Arşivi Temizle</button></div>
      {library.error && <p className="archive-error" role="alert">{library.error}</p>}
      {error && <p className="archive-error" role="alert">{error}</p>}
      {!records.length ? <div className="archive-empty"><Archive size={28} strokeWidth={1.3} aria-hidden="true" /><p>{ready ? "Henüz kaydedilmiş görüşme yok." : "Arşiv yükleniyor…"}</p><span>Görüşme tamamlandığında dökümü burada bulabilirsiniz.</span></div> : <div className="archive-list" aria-label="Kaydedilmiş görüşmeler">{records.map((record) => <button type="button" key={record.id} className={`archive-record ${selectedId === record.id ? "selected" : ""}`} aria-pressed={selectedId === record.id} onClick={() => setSelectedId(record.id)}>
        <span className="archive-record-icon">{record.sessionType === "browser" ? <Monitor size={19} strokeWidth={1.5} aria-hidden="true" /> : <Phone size={19} strokeWidth={1.5} aria-hidden="true" />}</span>
        <span className="archive-record-copy"><span className="archive-record-title">{record.participantName}<span className={`archive-outcome ${record.outcome}`} aria-label={record.outcome === "error" ? "Hatayla sonlandı" : "Normal sonlandı"} /></span><span className="archive-record-meta">{record.sessionType === "browser" ? "Tarayıcı" : "Telefon"} · {archiveDate.format(record.startedAt)}</span></span>
        <span className="archive-record-duration" aria-label={`Görüşme süresi: ${duration(record.durationSeconds)}`}>{offset(record.durationSeconds * 1000)}</span><ChevronRight className="archive-record-chevron" size={16} aria-hidden="true" />
      </button>)}</div>}
      {open && selected && <section id="archive-detail" className="archive-detail" aria-label={`${selected.participantName} arşiv dökümü`}>
        <div className="archive-detail-heading"><h3>{selected.participantName}</h3><span>{duration(selected.durationSeconds)}</span></div>
        <p className="archive-date">{exactDate.format(selected.startedAt)}</p>
        <RecordingControls key={selected.id} recording={selected.phone?.recording} library={library} />
        <details className="archive-cost-details archive-disclosure">
        <summary>Kullanım ve maliyet</summary>
        <dl className="archive-metadata">
          <div><dt>Görüşme türü</dt><dd>{selected.sessionType === "browser" ? "Tarayıcı" : "Telefon"} · {selected.voice}</dd></div>
          <div><dt>OpenAI kullanımı</dt><dd>{selected.usageSeconds == null ? "Bildirilmedi" : `${decimal.format(selected.usageSeconds)} sn · ${selected.finalUsageConfirmed ? "son kullanım doğrulandı" : "son kullanım doğrulanmadı"}`}</dd></div>
          <div><dt>Tahmini OpenAI maliyeti</dt><dd>{selectedEstimate == null ? "Hesaplanamadı" : `${cost.format(selectedEstimate)} USD`}</dd></div>
          {selected.pricePerMinuteUsd !== null && <div><dt>Kayıtlı OpenAI tarifesi</dt><dd>{cost.format(selected.pricePerMinuteUsd)} USD/dk</dd></div>}
          {selected.sessionType === "phone" && <>
            <div><dt>Twilio telefon süresi</dt><dd>{selected.phone?.twilioDurationSeconds == null ? "Bildirilmedi" : `${decimal.format(selected.phone.twilioDurationSeconds)} sn · ${selected.phone.twilioUsageConfirmed ? "son süre doğrulandı" : "son süre doğrulanamadı"}`}</dd></div>
            <div><dt>Tahmini Twilio maliyeti</dt><dd>{selectedTwilioEstimate == null ? "Hesaplanamadı; süre veya tarife eksik" : `${cost.format(selectedTwilioEstimate)} USD`}</dd></div>
            {selected.phone?.twilioVoicePricePerMinuteUsd != null && <div><dt>Kayıtlı Twilio arama tarifesi</dt><dd>{cost.format(selected.phone.twilioVoicePricePerMinuteUsd)} USD/dk</dd></div>}
            {selected.phone?.twilioMediaPricePerMinuteUsd != null && <div><dt>Kayıtlı Media Streams tarifesi</dt><dd>{cost.format(selected.phone.twilioMediaPricePerMinuteUsd)} USD/dk</dd></div>}
          </>}
        </dl>
        {selected.sessionType === "phone" && <p className="archive-notice">Twilio tahmini arama ve Media Streams ücretleri içindir; vergiler, ek ücretler ve numara kirasını kapsamaz. Son sürenin doğrulanması, faturanın doğrulandığı anlamına gelmez.</p>}
        {selected.outcome !== "error" && <p className={`archive-end ${selected.outcome}`}><strong>Görüşme tamamlandı</strong>{selected.endMessage}{selected.error && selected.error !== selected.endMessage && <span>{selected.error}</span>}</p>}
        <p className="archive-notice archive-estimate-note">Maliyet tahminidir; fatura tutarı değildir. Zaman damgaları görüşmenin başlangıcına göredir.</p>
        </details>
        {selected.outcome === "error" && <p className="archive-end error" role="alert"><strong>Hatayla sonlandı</strong>{selected.endMessage}{selected.error && selected.error !== selected.endMessage && <span>{selected.error}</span>}</p>}
        <details className="archive-transcript-details archive-disclosure">
        <summary><FileText size={17} aria-hidden="true" /> Yazılı döküm <span>{paragraphs.length} bölüm</span></summary>
        <button type="button" className="text-button" onClick={() => downloadArchiveRecord(selected)}><Download size={15} aria-hidden="true" /> Metin Olarak İndir</button>
        <div className="archive-transcript" aria-label="Kronolojik konuşma dökümü">{paragraphs.length ? paragraphs.map((fragment, index) => <div className={`archived-fragment ${fragment.speaker}`} key={`${fragment.id}-${index}`}><div><strong>{fragment.speaker === "davut" ? "Davut" : selected.participantName}</strong><time>{offset(fragment.startMs)}</time></div><p>{fragment.text}</p></div>) : <p className="archive-notice">Bu görüşmede transkript parçası alınmadı.</p>}</div>
        </details>
        <div className="archive-actions"><button type="button" className="text-button danger-text" onClick={() => onDelete(selected.id)}><Trash2 size={15} aria-hidden="true" /> Bu Görüşmeyi Sil</button></div>
      </section>}
      {open && unmatched.length > 0 && <section className="recording-recovery" aria-label="Yerel dökümü bulunamayan ses kayıtları"><h3>Dökümden bağımsız ses kayıtları</h3><p className="archive-notice">Bu kayıtların yazılı dökümü bu tarayıcıda bulunamadı veya kimliği eşleşmedi. Kişi adı tahmin edilmez. Tarih ve sesi kontrol ederek doğru görüşmeyi seçin.</p>{unmatched.map((item) => <details key={item.sessionId} open={selectedRecoveryId === item.sessionId} onToggle={(event) => { if (event.currentTarget.open) setSelectedRecoveryId(item.sessionId); else setSelectedRecoveryId((value) => value === item.sessionId ? null : value); }}><summary>{exactDate.format(item.createdAt)} · Telefon ses kaydı</summary>{selectedRecoveryId === item.sessionId && <RecordingControls recording={item} library={library} />}</details>)}</section>}
      <details className="archive-storage-details archive-disclosure"><summary>Saklama bilgileri</summary><p className="archive-notice">Dökümler yalnızca bu tarayıcıda saklanır. Tarayıcı verilerini temizlemek yazılı arşivi silebilir. Yeni telefon ses kayıtları Mac’te Documents/Davut/Kayitlar klasöründe saklanır. Eski Twilio kayıtları korunur. Dökümü silmek ses kaydını veya indirdiğiniz kopyaları silmez.</p></details>
    </div>
  </details>;
}
