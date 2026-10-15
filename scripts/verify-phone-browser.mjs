/** Isolated browser simulations. All API routes are mocked; no calls or microphone access. */
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
const browser = await chromium.launch({ channel: "chrome", headless: true });
const baseURL = process.env.TEST_BASE_URL || "http://127.0.0.1:3000";
const failures = [];
let passed = 0;
const defaultConfig = { ready: true, bridgeAvailable: true, missing: [], allowedNumbers: ["+905321234567"], fromNumber: "+12025550123", limitMinutes: 2, twilioVoicePricePerMinuteUsd: 0.2, twilioMediaPricePerMinuteUsd: 0.004, openAiPricePerMinuteUsd: 0.05 };
const phoneSession = (phase = "dialing") => ({
  status: phase === "dialing" || phase === "ringing" ? "connecting" : "live", message: "Telefon görüşmesi bağlanıyor.", error: null,
  sessionId: null, startedAt: Date.now(), endedAt: null, transcripts: [], commands: [], localSessionId: "phone_test_session", participantName: "Deniz", sessionType: "phone", voice: "cedar", endReason: null,
  usageSeconds: null, finalUsageConfirmed: false, micMuted: false, playbackBlocked: false, audioOutputReady: true, greetingStatus: "waiting", greetingError: null, limitMinutes: 2, volume: 0.85, audioInputs: [], devicesLoading: false, microphoneError: null, disclosureStatus: "not-sent",
  phone: { phase, requestedAt: Date.now(), answeredAt: null, twilioDurationSeconds: null, twilioUsageConfirmed: false, twilioVoicePricePerMinuteUsd: 0.2, twilioMediaPricePerMinuteUsd: 0.004, twilioEstimatedCostUsd: null, openAiPricePerMinuteUsd: 0.05 },
});
async function test(name, run) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try { await run(page); assert.deepEqual(errors, []); passed++; console.log(`PASS (phone simulation): ${name}`); }
  catch (error) { failures.push(name); console.error(`FAIL (phone simulation): ${name}\n${error.stack || error}`); console.error({ errors, panel: await page.locator("#phone-integration-note").textContent().catch(() => "missing") }); }
  finally { await context.close(); }
}
async function setup(page, options = {}) {
  const state = { config: { ...defaultConfig, ...options.config }, session: options.session ?? null, actions: [], reads: 0, offline: false, ackFails: false, stopFails: false, commandPending: false, commandSendFails: false };
  await page.addInitScript(({ storageFails }) => {
    window.__phoneMicrophoneRequests = 0;
    Object.defineProperty(navigator.mediaDevices, "enumerateDevices", { configurable: true, value: async () => [] });
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", { configurable: true, value: async () => { window.__phoneMicrophoneRequests++; throw new Error("Phone tests must never request microphone"); } });
    if (storageFails) {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) { if (key === "davut.conversation-archive.v1") throw new DOMException("quota", "QuotaExceededError"); return original.call(this, key, value); };
    }
  }, { storageFails: !!options.storageFails });
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== new URL(baseURL).origin) return route.abort();
    if (url.pathname === "/api/config") return route.fulfill({ json: { apiKeyConfigured: true, model: "gpt-live-1", pricePerMinuteUsd: 0.05, pricingSource: "https://developers.openai.com/api/docs/models/gpt-live-1", pricingVerifiedAt: null } });
    if (url.pathname === "/api/live/session") throw new Error("Phone test attempted browser session");
    if (url.pathname === "/api/phone/recordings") return route.request().method() === "GET" ? route.fulfill({ json: { recordings: [] } }) : route.abort();
    if (url.pathname.startsWith("/api/phone/recordings/")) return route.abort();
    if (url.pathname !== "/api/phone") return route.continue();
    if (route.request().method() === "GET") state.reads++;
    if (state.offline) return route.abort();
    if (route.request().method() === "POST") {
      const action = route.request().postDataJSON(); state.actions.push(action);
      if (action.action === "start") state.session = phoneSession();
      if (action.action === "command") {
        const message = state.commandSendFails ? "Komut GPT-Live bağlantısına gönderilemedi; otomatik tekrar yapılmadı." : state.commandPending ? "Komut GPT-Live bağlantısına gönderildi; API onayı bekleniyor." : undefined;
        state.session.commands.push({ id: action.commandId, kind: action.kind, content: action.content, status: state.commandSendFails ? "error" : state.commandPending ? "pending" : "accepted", createdAt: Date.now(), source: "operator", message });
        if (state.commandSendFails) return route.fulfill({ status: 502, json: { error: message } });
      }
      if (action.action === "stop") {
        if (state.stopFails) { state.session.status = "ending"; state.session.phone.phase = "ending"; return route.fulfill({ status: 502, json: { error: "Twilio sonlandırma doğrulanamadı. Yeniden deneyin." } }); }
        state.session.status = "ended"; state.session.phone.phase = "ended"; state.session.endedAt = Math.max(Date.now(), state.session.startedAt);
        state.session.message = "Telefon görüşmesi sona erdi."; state.session.usageSeconds = 30; state.session.finalUsageConfirmed = true;
        state.session.phone.twilioDurationSeconds = 30; state.session.phone.twilioUsageConfirmed = true; state.session.phone.twilioEstimatedCostUsd = 0.204;
      }
      if (action.action === "archive") {
        if (state.ackFails) return route.fulfill({ status: 503, json: { error: "Arşiv onayı sunucuya ulaşmadı." } });
        state.session = null;
      }
    }
    return route.fulfill({ json: { config: state.config, session: state.session } });
  });
  await page.goto(baseURL);
  if (state.session) await expect(page.locator(".status-name")).toBeVisible();
  else await expect(page.getByText("Twilio hazır · arama onayla başlar")).toBeVisible();
  return state;
}
async function fillPhone(page) {
  await page.getByRole("button", { name: "Telefon", exact: true }).click();
  await page.getByLabel("Görüşülecek kişi", { exact: true }).fill("Deniz");
  await page.locator("#phone").fill("+90 532 123 45 67");
  await page.locator("#mission").fill("Gününü sor ve hafta sonu planları hakkında sohbet et.");
}
async function reveal(locator) {
  let closed = locator.locator("xpath=ancestor::details[not(@open)]");
  while (await closed.count()) {
    await closed.first().locator(":scope > summary").click();
    closed = locator.locator("xpath=ancestor::details[not(@open)]");
  }
}
async function startPhone(page) {
  await fillPhone(page);
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Telefonla Ara", exact: true }).click();
  await expect(page.locator(".status-name")).toHaveText("Aranıyor");
}

await test("explicit approval, mobile allowlist and fixed phone limit", async (page) => {
  const state = await setup(page);
  await fillPhone(page);
  await expect(page.locator("#limit")).toHaveValue("2");
  await expect(page.locator("#limit")).toBeDisabled();
  await page.locator("#phone").fill("+902121234567");
  await expect(page.getByRole("button", { name: "Telefonla Ara", exact: true })).toBeDisabled();
  await page.locator("#phone").fill("+905551234567");
  await expect(page.getByText("Bu numara izin verilen test numaraları arasında değil.")).toBeVisible();
  await page.locator("#phone").fill("+905321234567");
  let prompt = "";
  page.once("dialog", (dialog) => { prompt = dialog.message(); return dialog.dismiss(); });
  await page.getByRole("button", { name: "Telefonla Ara", exact: true }).click();
  assert.match(prompt, /Deniz/); assert.match(prompt, /\+905321234567/); assert.match(prompt, /cedar/); assert.match(prompt, /Gününü sor/); assert.match(prompt, /ücretlendirilir/);
  assert.equal(state.actions.length, 0);
  assert.equal(await page.evaluate(() => window.__phoneMicrophoneRequests), 0);
});

await test("explicit idle settings refresh replaces a stale allowlist without dialing or recurring polls", async (page) => {
  const state = await setup(page);
  await fillPhone(page);
  const dial = page.getByRole("button", { name: "Telefonla Ara", exact: true });
  const refresh = page.getByRole("button", { name: "Telefon ayarlarını yenile", exact: true, includeHidden: true });
  await reveal(refresh);
  const denied = page.getByText("Bu numara izin verilen test numaraları arasında değil.");
  let confirmations = 0;
  page.on("dialog", (dialog) => { confirmations++; return dialog.dismiss(); });
  await page.locator("#phone").fill("+90 (555) 123-45-67");
  await expect(denied).toBeVisible();
  await expect(dial).toBeDisabled();
  await page.waitForTimeout(500); // Let the one-off number-edit refresh finish.
  const oldReads = state.reads;
  state.config.allowedNumbers = ["+905551234567"];
  await page.waitForTimeout(900);
  assert.equal(state.reads, oldReads, "Idle panel must not repeatedly reload settings.");
  await expect(denied).toBeVisible();
  await refresh.click();
  await expect(denied).not.toBeVisible();
  await expect(dial).toBeEnabled();
  assert.equal(state.reads, oldReads + 1, "Refresh must make exactly one settings GET.");
  await page.locator("#phone").fill("+905321234567");
  await expect(denied).toBeVisible();
  await expect(dial).toBeDisabled();
  await page.locator("#phone").fill("+905441234567");
  await expect(denied).toBeVisible();
  await expect(dial).toBeDisabled();
  await page.waitForTimeout(500);
  const settledReads = state.reads;
  await page.waitForTimeout(900);
  assert.equal(state.reads, settledReads, "Settings refresh must not resume idle polling.");
  assert.equal(state.actions.length, 0);
  assert.equal(confirmations, 0);
  assert.equal(await page.evaluate(() => window.__phoneMicrophoneRequests), 0);
});

await test("number edits reload added and removed permissions once without dialing", async (page) => {
  const state = await setup(page);
  await fillPhone(page);
  const dial = page.getByRole("button", { name: "Telefonla Ara", exact: true });
  const denied = page.getByText("Bu numara izin verilen test numaraları arasında değil.");
  await page.waitForTimeout(500);
  const initialReads = state.reads;
  state.config.allowedNumbers = ["+905321234567", "+905551234567"];
  // Several edits within the debounce window must produce a single local GET.
  await page.locator("#phone").fill("+905441234567");
  await page.locator("#phone").fill("+90 (555) 123-45-67");
  await expect(dial).toBeEnabled();
  await expect(denied).not.toBeVisible();
  assert.equal(state.reads, initialReads + 1);
  state.config.allowedNumbers = ["+905321234567"];
  await page.locator("#phone").fill("+905441234567");
  await page.locator("#phone").fill("+905551234567");
  await expect(denied).toBeVisible();
  await expect(dial).toBeDisabled();
  assert.equal(state.reads, initialReads + 2);
  await page.waitForTimeout(900);
  assert.equal(state.reads, initialReads + 2, "Number edits must not start recurring idle polls.");
  assert.equal(state.actions.length, 0);
  assert.equal(await page.evaluate(() => window.__phoneMicrophoneRequests), 0);
});

await test("phone call statuses, transcripts, commands, costs, hangup and archive", async (page) => {
  const state = await setup(page); await startPhone(page);
  assert.equal(state.actions.filter((a) => a.action === "start").length, 1);
  assert.equal(state.actions[0].confirmed, true);
  assert.match(state.actions[0].requestId, /^[0-9a-f-]{36}$/);
  await reveal(page.locator("#person-name"));
  await expect(page.getByRole("button", { name: "Tarayıcı", exact: true })).toBeDisabled();
  state.session.phone.phase = "ringing";
  await expect(page.locator(".status-name")).toHaveText("Çalıyor");
  state.session.phone.phase = "connected"; state.session.status = "live"; state.session.phone.answeredAt = Date.now();
  await expect(page.locator(".status-name")).toHaveText("Bağlandı");
  state.session.phone.phase = "speaking"; state.session.greetingStatus = "output-observed"; state.session.usageSeconds = 30; state.session.phone.twilioDurationSeconds = 30; state.session.phone.twilioEstimatedCostUsd = 0.204;
  state.session.transcripts = [{ id: "d", speaker: "davut", text: "Merhaba, ben Davut. Yapay zekâ asistanıyım.", startMs: 0, endMs: 2000 }, { id: "p", speaker: "interlocutor", text: "Merhaba Davut, nasılsın?", startMs: 2200, endMs: 3500 }];
  await expect(page.locator(".status-name")).toHaveText("Görüşme sürüyor");
  await expect(page.locator(".transcript-entry.davut")).toContainText("Yapay zekâ asistanıyım");
  await expect(page.locator(".transcript-entry.interlocutor")).toContainText("Merhaba Davut, nasılsın?");
  await expect(page.locator(".cost-metric")).toContainText("0,0250");
  await expect(page.getByTestId("twilio-estimate")).toHaveText("0,2040 USD");
  await page.locator("#instruction").fill("Basketbol hakkında sohbet et."); await page.getByRole("button", { name: "Gönder", exact: true }).click();
  await expect(page.locator(".command-status")).toContainText("Oturuma iletildi");
  assert.equal(state.actions.find((a) => a.action === "command").kind, "commentary");
  await page.getByRole("button", { name: "Görüşmeyi Bitir", exact: true }).click();
  await expect(page.getByTestId("archive-count")).toHaveText("1 görüşme");
  await expect.poll(() => state.actions.filter((a) => a.action === "archive").length).toBe(1);
  const record = await page.evaluate(() => JSON.parse(localStorage.getItem("davut.conversation-archive.v1")).records[0]);
  assert.equal(record.sessionType, "phone"); assert.equal(record.transcripts.length, 2); assert.equal(record.phone.twilioEstimatedCostUsd, 0.204);
  assert.equal(await page.evaluate(() => window.__phoneMicrophoneRequests), 0);
  await expect(page.locator(".transcript-grid")).not.toContainText("Yapay zekâ asistanıyım");
});

await test("refresh recovers call; sync loss retains state; hangup can be retried", async (page) => {
  const state = await setup(page, { session: phoneSession("connected") });
  await expect(page.locator(".status-name")).toHaveText("Bağlandı");
  await page.reload(); await expect(page.locator(".status-name")).toHaveText("Bağlandı");
  state.offline = true;
  await expect(page.getByText(/Arama durumu doğrulanamıyor/)).toBeVisible();
  await expect(page.locator(".status-name")).toHaveText("Bağlandı");
  state.offline = false;
  await expect(page.getByText(/Arama durumu doğrulanamıyor/)).toHaveCount(0);
  state.stopFails = true; await page.getByRole("button", { name: "Görüşmeyi Bitir", exact: true }).click();
  await expect(page.locator(".status-name")).toHaveText("Sonlandırılıyor");
  await expect(page.getByRole("button", { name: "Görüşmeyi Bitir", exact: true })).toBeEnabled();
  state.stopFails = false; await page.getByRole("button", { name: "Görüşmeyi Bitir", exact: true }).click();
  await expect(page.getByTestId("archive-count")).toHaveText("1 görüşme");
  assert.equal(state.actions.filter((a) => a.action === "start").length, 0);
});

await test("archive write failure keeps terminal transcript and never acknowledges early", async (page) => {
  const state = await setup(page, { storageFails: true, session: phoneSession("connected") });
  await expect(page.locator(".status-name")).toHaveText("Bağlandı");
  await page.getByRole("button", { name: "Görüşmeyi Bitir", exact: true }).click();
  await expect(page.getByText("Görüşme arşivlenemedi; dökümünüz hâlâ burada.")).toBeVisible();
  assert.equal(state.actions.filter((a) => a.action === "archive").length, 0);
  await expect(page.getByRole("button", { name: "Telefonla Ara", exact: true })).toBeDisabled();
});

await test("failed archive acknowledgement keeps local record and supports retry", async (page) => {
  const state = await setup(page, { session: phoneSession("connected") }); state.ackFails = true;
  await expect(page.locator(".status-name")).toHaveText("Bağlandı");
  await page.getByRole("button", { name: "Görüşmeyi Bitir", exact: true }).click();
  await expect(page.getByTestId("archive-count")).toHaveText("1 görüşme");
  await expect(page.getByRole("button", { name: "Arşiv Onayını Tekrar Gönder" })).toBeEnabled();
  state.ackFails = false; await page.getByRole("button", { name: "Arşiv Onayını Tekrar Gönder" }).click();
  await expect(page.getByRole("button", { name: "Arşiv Onayını Tekrar Gönder" })).toHaveCount(0);
  await expect(page.getByTestId("archive-count")).toHaveText("1 görüşme");
});

await test("idle stops GETs; focus discovers a call; hidden polling pauses and visible return recovers transcript", async (page) => {
  const state = await setup(page);
  const idleReads = state.reads;
  await page.waitForTimeout(900);
  assert.equal(state.reads, idleReads, "Idle panel must not query continuously.");
  state.session = phoneSession("connected");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator(".status-name")).toHaveText("Bağlandı");
  const activeReads = state.reads;
  await expect.poll(() => state.reads - activeReads, { timeout: 1_500 }).toBeGreaterThanOrEqual(3);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const hiddenReads = state.reads;
  await page.waitForTimeout(900);
  assert.equal(state.reads, hiddenReads, "Hidden panel must pause periodic GETs.");
  state.session.transcripts = [{ id: "visible-recovery", speaker: "interlocutor", text: "Panel yeniden açılınca bu cümle görünsün.", startMs: 0, endMs: 100 }];
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.locator(".transcript-entry.interlocutor")).toContainText("Panel yeniden açılınca bu cümle görünsün.");
  assert.equal(state.actions.length, 0);
  assert.equal(await page.evaluate(() => window.__phoneMicrophoneRequests), 0);
});

await test("phone command delivery, API acknowledgement and send failure remain distinct without automatic retry", async (page) => {
  const state = await setup(page, { session: phoneSession("connected") });
  state.commandPending = true;
  await page.locator("#instruction").fill("Hafta sonu planlarını sor.");
  await page.getByRole("button", { name: "Gönder", exact: true }).click();
  await expect(page.getByTestId("phone-command-detail")).toHaveText("Komut GPT-Live bağlantısına gönderildi; API onayı bekleniyor.");
  await expect(page.locator(".command-status")).not.toContainText("Oturuma iletildi");
  state.session.commands[0].status = "accepted";
  state.session.commands[0].message = "Öneri için API onayı alındı.";
  await expect(page.locator(".command-status")).toContainText("konuşmada uygulanıp uygulanmadığını dinleyerek doğrulayın");
  await expect(page.getByTestId("phone-command-detail")).toHaveText("Öneri için API onayı alındı.");
  state.commandSendFails = true;
  await page.locator("#instruction").fill("Seyahat planlarından söz et.");
  await page.getByRole("button", { name: "Gönder", exact: true }).click();
  await expect(page.getByTestId("phone-command-detail")).toHaveText("Komut GPT-Live bağlantısına gönderilemedi; otomatik tekrar yapılmadı.");
  await expect(page.locator(".command-status")).toContainText("İletim başarısız");
  await expect(page.locator("#instruction")).toHaveValue("Seyahat planlarından söz et.");
  await page.waitForTimeout(800);
  assert.equal(state.actions.filter((action) => action.action === "command").length, 2);
  assert.equal(state.actions.filter((action) => action.action === "start").length, 0);
});

for (const width of [1440, 768, 390]) await test(`phone panel readable without overflow at ${width}px`, async (page) => {
  await page.setViewportSize({ width, height: 980 }); await setup(page); await fillPhone(page);
  const metrics = await page.evaluate(() => {
    const sizes = [...document.querySelectorAll("main *")].filter((el) => el.getClientRects().length && [...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim())).map((el) => parseFloat(getComputedStyle(el).fontSize));
    return { minimum: Math.min(...sizes), overflow: document.documentElement.scrollWidth > innerWidth };
  });
  assert.ok(metrics.minimum >= 14); assert.equal(metrics.overflow, false);
  await page.screenshot({ path: `/tmp/davut-phone-${width}.png`, fullPage: true });
});
await browser.close();
console.log(JSON.stringify({ passed, failed: failures.length, failures }, null, 2));
if (failures.length) process.exitCode = 1;
