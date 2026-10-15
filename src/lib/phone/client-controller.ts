import type { CommandKind } from "../live/types";
import type { PhoneAction, PhoneConfiguration, PhoneStartRequest, PhoneView } from "./types";

export interface PhoneClientSnapshot {
  config: PhoneConfiguration | null;
  session: PhoneView["session"];
  loading: boolean;
  actionPending: boolean;
  startUncertain: boolean;
  error: string;
}

const syncError = "Telefon sunucusuyla bağlantı kesildi. Arama durumu doğrulanamıyor; görüşmenin bittiğini varsaymayın. Bağlantı yeniden kontrol ediliyor.";
class PhoneResponseError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/** Local control API only. This class never accesses a microphone or provider API. */
export class PhoneClientController {
  private state: PhoneClientSnapshot = { config: null, session: null, loading: true, actionPending: false, startUncertain: false, error: "" };
  private listeners = new Set<() => void>();
  private disposed = false;
  private revision = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private requests = new Set<AbortController>();
  private refreshing: Promise<void> | null = null;
  private polling = false;
  private visible = true;
  private syncFailed = false;
  constructor(private readonly request: typeof fetch = (...args) => fetch(...args), private readonly intervalMs = 250) {}
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private update(update: Partial<PhoneClientSnapshot>) {
    if (this.disposed) return;
    this.state = { ...this.state, ...update };
    this.listeners.forEach((listener) => listener());
  }
  startPolling() {
    if (this.disposed || this.polling) return;
    this.polling = true;
    if (this.visible) void this.refresh();
  }
  setVisible(visible: boolean) {
    if (this.disposed || this.visible === visible) return;
    this.visible = visible;
    this.clearTimer();
    // Hidden panels do not affect the server's call or duration limit. On return,
    // recover the current/final snapshot before starting another polling cycle.
    if (visible && this.polling) void this.refresh();
  }
  private clearTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
  private schedule() {
    this.clearTimer();
    if (this.disposed || !this.polling || !this.visible || this.state.actionPending || this.refreshing) return;
    const active = this.state.session && ["connecting", "live", "ending"].includes(this.state.session.status);
    // A healthy idle/terminal panel needs no repeating GETs. Explicit refresh,
    // focus/visibility and POST responses discover or resume sessions.
    if (!active && !this.state.startUncertain && !this.syncFailed) return;
    this.timer = setTimeout(() => { this.timer = null; void this.refresh(); }, this.syncFailed ? 1_000 : this.intervalMs);
  }
  refresh(): Promise<void> {
    if (this.disposed || this.state.actionPending) return Promise.resolve();
    if (this.refreshing) return this.refreshing;
    this.clearTimer();
    const revision = this.revision;
    this.refreshing = this.read().then((view) => {
      if (revision !== this.revision) return;
      // A restarted bridge cannot prove an existing PSTN call has actually ended.
      // Retain its last state, and never silently lose the final local archive snapshot.
      const missingSession = this.state.session && !view.session;
      const uncertain = this.state.startUncertain && !view.session;
      // The local route reports an unavailable bridge as a safe HTTP 200 view.
      // Keep bounded recovery polling even when there is no known call yet.
      this.syncFailed = view.config.bridgeAvailable === false || !!(uncertain || (missingSession && !["ended", "error"].includes(this.state.session!.status)));
      this.update({ config: view.config, session: view.session ?? this.state.session, loading: false, startUncertain: uncertain,
        error: uncertain || (missingSession && !["ended", "error"].includes(this.state.session!.status))
          ? "Telefon sunucusu önceki görüşmenin durumunu doğrulayamıyor. Yeni arama engellendi; Twilio konsolundan önceki aramanın durumunu kontrol edin." : "" });
    }).catch(() => {
      if (revision === this.revision) { this.syncFailed = true; this.update({ loading: false, error: syncError }); }
    }).finally(() => { this.refreshing = null; this.schedule(); });
    return this.refreshing;
  }
  private async read(action?: PhoneAction): Promise<PhoneView> {
    const abort = new AbortController();
    this.requests.add(abort);
    const timeout = setTimeout(() => abort.abort(), 15_000);
    try {
      const response = await this.request("/api/phone", {
        method: action ? "POST" : "GET", cache: "no-store", credentials: "same-origin", signal: abort.signal,
        ...(action ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(action) } : {}),
      });
      const value: unknown = await response.json();
      if (!response.ok) {
        const message = value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : "Telefon işlemi tamamlanamadı.";
        throw new PhoneResponseError(message, response.status);
      }
      if (!value || typeof value !== "object" || !("config" in value) || !("session" in value) || !value.config || typeof value.config !== "object" || !("ready" in value.config)) throw new Error("Telefon sunucusu geçersiz yanıt verdi.");
      return value as PhoneView;
    } finally { clearTimeout(timeout); this.requests.delete(abort); }
  }
  private async action(action: PhoneAction): Promise<void> {
    if (this.disposed) throw new Error("Telefon bağlantısı kapalı.");
    if (this.state.actionPending) throw new Error("Önce devam eden telefon işleminin tamamlanmasını bekleyin.");
    this.clearTimer();
    this.revision++;
    this.update({ actionPending: true, error: "" });
    try {
      const view = await this.read(action);
      this.syncFailed = false;
      this.update({ ...view, loading: false, startUncertain: false });
    } catch (error) {
      const message = error instanceof Error && error.name !== "AbortError" ? error.message : "Telefon işleminin sonucu doğrulanamadı. Arama durumunu kontrol edin.";
      const rejectedBeforeDial = error instanceof PhoneResponseError && [400, 401, 403, 422, 429].includes(error.status);
      this.update({ error: message, ...(action.action === "start" ? { startUncertain: !rejectedBeforeDial } : {}) });
      throw new Error(message);
    } finally { this.update({ actionPending: false }); this.schedule(); }
  }
  async start(settings: PhoneStartRequest) {
    if (this.state.session || this.state.startUncertain || this.state.loading) throw new Error("Önce mevcut telefon görüşmesinin durumu ve arşivi tamamlanmalı.");
    await this.action({ action: "start", ...settings });
  }
  async command(content: string, kind: CommandKind) {
    const sessionId = this.state.session?.localSessionId;
    if (!sessionId || this.state.session?.status !== "live") throw new Error("Yönlendirme için telefon görüşmesinin bağlanmasını bekleyin.");
    await this.action({ action: "command", sessionId, commandId: crypto.randomUUID(), kind, content });
  }
  async stop() {
    const sessionId = this.state.session?.localSessionId;
    if (sessionId) await this.action({ action: "stop", sessionId });
  }
  async acknowledgeArchive(sessionId: string) { await this.action({ action: "archive", sessionId }); }
  dispose() {
    this.disposed = true;
    this.clearTimer();
    this.requests.forEach((request) => request.abort());
    this.listeners.clear();
  }
}
