/** Recording UI simulations. Every API is mocked and all external traffic is blocked. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";
const baseURL = process.env.TEST_BASE_URL || "http://127.0.0.1:3000";
const failures = [];
let passed = 0;
const id = "10000000-0000-4000-8000-000000000001";
const createdAt = 1_790_000_000_000;
const metadata = (overrides = {}) => ({ storage: "local", fileId: overrides.sessionId ?? id, format: "mp3", partial: false, warning: null, sessionId: id, requested: true, consentConfirmed: true, callSid: `CA${"1".repeat(32)}`, recordingSid: null, status: "completed", stopped: false, channels: 2, durationSeconds: 74, pricePerMinuteUsd: 0.0025, estimatedCostUsd: 0.005, error: null, createdAt, updatedAt: createdAt + 100_000, ...overrides });
const legacyMetadata = (overrides = {}) => metadata({ storage: undefined, fileId: undefined, format: undefined, partial: undefined, warning: undefined, recordingSid: `RE${"2".repeat(32)}`, ...overrides });
const syntheticWav = Buffer.alloc(44 + 8_000 * 4 * 4);
syntheticWav.write("RIFF", 0); syntheticWav.writeUInt32LE(syntheticWav.length - 8, 4); syntheticWav.write("WAVEfmt ", 8); syntheticWav.writeUInt32LE(16, 16); syntheticWav.writeUInt16LE(1, 20); syntheticWav.writeUInt16LE(2, 22); syntheticWav.writeUInt32LE(8_000, 24); syntheticWav.writeUInt32LE(32_000, 28); syntheticWav.writeUInt16LE(4, 32); syntheticWav.writeUInt16LE(16, 34); syntheticWav.write("data", 36); syntheticWav.writeUInt32LE(syntheticWav.length - 44, 40);
for (let frame = 0; frame < 32_000; frame++) { syntheticWav.writeInt16LE(Math.round(2_000 * Math.sin(frame / 8_000 * 440 * Math.PI * 2)), 44 + frame * 4); syntheticWav.writeInt16LE(Math.round(2_000 * Math.sin(frame / 8_000 * 660 * Math.PI * 2)), 46 + frame * 4); }
// Generate test tones in memory: no recorded audio or binary fixture is needed in Git.
function encodeSyntheticMp3(wav) {
  for (const executable of ["ffmpeg", "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"]) {
    try {
      return execFileSync(executable, ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-codec:a", "libmp3lame", "-ar", "16000", "-ac", "2", "-b:a", "64k", "-f", "mp3", "pipe:1"], {
        input: wav, shell: false, timeout: 10_000, maxBuffer: 1_048_576, stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw new Error("Kayıt tarayıcı testi kurulamadı: FFmpeg sentetik MP3 üretemedi. libmp3lame desteğini kontrol edin.");
    }
  }
  throw new Error("Kayıt tarayıcı testleri için FFmpeg gerekir. FFmpeg'i kurup PATH'e ekleyin; testler gerçek ses kaydı kullanmaz.");
}
const syntheticMp3 = encodeSyntheticMp3(syntheticWav);
const browser = await chromium.launch({ channel: "chrome", headless: true });
const config = { ready: true, bridgeAvailable: true, missing: [], allowedNumbers: ["+905321234567"], fromNumber: null, limitMinutes: 2, twilioVoicePricePerMinuteUsd: 0.2, twilioMediaPricePerMinuteUsd: 0.004, twilioRecordingPricePerMinuteUsd: 0.0025, openAiPricePerMinuteUsd: 0.05 };
const phoneDetails = () => ({ phase: "ended", requestedAt: createdAt, answeredAt: createdAt + 1000, twilioDurationSeconds: 74, twilioUsageConfirmed: true, twilioVoicePricePerMinuteUsd: 0.2, twilioMediaPricePerMinuteUsd: 0.004, twilioEstimatedCostUsd: 0.408, openAiPricePerMinuteUsd: 0.05 });
const archive = (recording = metadata()) => ({ id, participantName: "Test Katılımcısı", startedAt: createdAt, endedAt: createdAt + 75_000, durationSeconds: 74, sessionType: "phone", voice: "cedar", transcripts: [{ id: "d", speaker: "davut", text: "Deneme konuşma dökümü.", startMs: 0, endMs: 1000 }], usageSeconds: 74, finalUsageConfirmed: true, pricePerMinuteUsd: 0.05, estimatedCostUsd: 0.062, outcome: "normal", endMessage: "Görüşme bitti.", error: null, phone: { ...phoneDetails(), ...(recording ? { recording } : {}) } });
const active = (recording) => ({ status: "live", message: "Telefon görüşmesi sürüyor.", error: null, sessionId: null, startedAt: createdAt, endedAt: null, transcripts: [], commands: [], localSessionId: id, participantName: "Test Katılımcısı", sessionType: "phone", voice: "cedar", endReason: null, usageSeconds: 20, finalUsageConfirmed: false, micMuted: false, playbackBlocked: false, audioOutputReady: true, greetingStatus: "output-observed", greetingError: null, limitMinutes: 2, volume: 0.8, audioInputs: [], devicesLoading: false, microphoneError: null, disclosureStatus: "not-sent", phone: { ...phoneDetails(), phase: "speaking", recording } });
async function test(name, run) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try { await run(page); assert.deepEqual(errors, []); passed++; console.log(`PASS (recording simulation): ${name}`); }
  catch (error) { failures.push(name); console.error(`FAIL (recording simulation): ${name}\n${error.stack || error}`); }
  finally { await context.close(); }
}
async function setup(page, options = {}) {
  const state = { recordings: options.recordings ?? [], archives: options.archives ?? [], session: options.session ?? null, actions: [], phoneActions: [], mediaReads: [], deleteFails: false, stopFails: false, downloadFails: false, refreshCompletes: false };
  await page.addInitScript(({ archives }) => {
    if (archives.length) localStorage.setItem("davut.conversation-archive.v1", JSON.stringify({ version: 1, records: archives }));
    Object.defineProperty(navigator.mediaDevices, "enumerateDevices", { configurable: true, value: async () => [] });
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", { configurable: true, value: async () => { throw new Error("No microphone in recording simulation"); } });
  }, { archives: state.archives });
  await page.context().route("**/*", async (route) => {
    const request = route.request(); const url = new URL(request.url());
    if (url.origin !== new URL(baseURL).origin) return route.abort();
    if (url.pathname === "/api/config") return route.fulfill({ json: { apiKeyConfigured: true, model: "gpt-live-1", pricePerMinuteUsd: 0.05 } });
    if (url.pathname === "/api/phone") {
      if (request.method() === "POST") {
        const action = request.postDataJSON(); state.phoneActions.push(action);
        if (action.action === "start") state.session = active(action.recordAudio ? metadata({ status: "requested", recordingSid: null, format: null, durationSeconds: null, channels: null, estimatedCostUsd: null }) : undefined);
        if (action.action === "archive") state.session = null;
      }
      return route.fulfill({ json: { config, session: state.session } });
    }
    if (url.pathname === "/api/phone/recordings") {
      if (request.method() === "GET") return route.fulfill({ json: { recordings: state.recordings } });
      const action = request.postDataJSON(); state.actions.push(action);
      const record = state.recordings.find((item) => item.sessionId === action.sessionId);
      if (!record) return route.fulfill({ status: 404, json: { error: "Kayıt bulunamadı." } });
      if (action.action === "stop" && state.stopFails) return route.fulfill({ status: 502, json: { error: "Ses kaydı sunucusuna ulaşılamadı." } });
      if (action.action === "delete" && state.deleteFails) return route.fulfill({ status: 502, json: { error: "Twilio kaydı silinemedi. Yeniden deneyin." } });
      if (action.action === "delete") { record.status = "deleted"; record.stopped = true; }
      if (action.action === "stop") { record.status = "processing"; record.stopped = true; }
      if (action.action === "refresh" && state.refreshCompletes) Object.assign(record, metadata());
      record.updatedAt++;
      if (state.session) state.session.phone.recording = record;
      return route.fulfill({ json: { recording: record } });
    }
    if (url.pathname === "/api/phone/recordings/media") {
      state.mediaReads.push({ method: request.method(), query: Object.fromEntries(url.searchParams), headers: request.headers() });
      if (state.downloadFails) return route.fulfill({ status: 502, json: { error: "Medya alınamadı." } });
      const isWav = url.searchParams.get("format") === "wav";
      const media = isWav ? syntheticWav : syntheticMp3;
      const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers().range || "");
      const start = range ? Number(range[1]) : 0; const end = range?.[2] ? Math.min(Number(range[2]), media.length - 1) : media.length - 1;
      return route.fulfill({ status: range ? 206 : 200, contentType: isWav ? "audio/wav" : "audio/mpeg", body: request.method() === "HEAD" ? Buffer.alloc(0) : media.subarray(start, end + 1), headers: {
        "Accept-Ranges": "bytes", "Content-Length": String(end - start + 1),
        ...(range ? { "Content-Range": `bytes ${start}-${end}/${media.length}` } : {}),
        ...(url.searchParams.get("download") ? { "Content-Disposition": `attachment; filename=test.${isWav ? "wav" : "mp3"}` } : {}),
      } });
    }
    if (url.pathname.startsWith("/api/")) return route.abort();
    return route.continue();
  });
  await page.goto(baseURL);
  if (options.session) await expect(page.locator(".status-name")).toHaveText("Görüşme sürüyor");
  else await expect(page.getByText("Twilio hazır · arama onayla başlar")).toBeVisible();
  return state;
}
async function fill(page) {
  await page.getByRole("button", { name: "Telefon", exact: true }).click();
  await page.locator("#person-name").fill("Test Katılımcısı");
  await page.locator("#phone").fill("+905321234567");
  await page.locator("#mission").fill("Kısa bir deneme sohbeti yap.");
}
async function selectArchive(page) { await page.locator(".archive-record").first().click(); }
await test("recording defaults off; prior consent and separate call confirmation are required", async (page) => {
  const state = await setup(page); await fill(page);
  await expect(page.locator("#record-audio")).not.toBeChecked();
  await expect(page.locator("#recording-consent")).toHaveCount(0);
  await page.locator("#record-audio").check();
  await expect(page.getByRole("button", { name: "Telefonla Ara", exact: true })).toBeDisabled();
  await expect(page.locator("#participant-informed")).not.toBeChecked();
  await expect(page.locator("#recording-consent")).toBeDisabled();
  await page.locator("#participant-informed").check();
  await page.locator("#recording-consent").check();
  let prompt = ""; page.once("dialog", (dialog) => { prompt = dialog.message(); return dialog.dismiss(); });
  await page.getByRole("button", { name: "Telefonla Ara", exact: true }).click();
  assert.match(prompt, /Ses kaydı: Açık/); assert.equal(state.phoneActions.length, 0);
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Telefonla Ara", exact: true }).click();
  assert.equal(state.phoneActions.length, 1); assert.equal(state.phoneActions[0].recordAudio, true); assert.equal(state.phoneActions[0].recordingConsent, true); assert.equal(state.phoneActions[0].participantInformed, true);
  await expect(page.locator(".live-recording")).toContainText("Kayıt istendi; başlaması bekleniyor");
  await expect(page.locator("#participant-informed")).not.toBeChecked(); await expect(page.locator("#record-audio")).not.toBeChecked();
});
await test("recording disabled sends no consent and browser mode has no recording control", async (page) => {
  const state = await setup(page); await expect(page.locator("#record-audio")).toHaveCount(0); await expect(page.locator("#participant-informed")).toHaveCount(0); await fill(page);
  page.once("dialog", (dialog) => dialog.accept()); await page.getByRole("button", { name: "Telefonla Ara", exact: true }).click();
  assert.equal(state.phoneActions[0].recordAudio, false); assert.equal(state.phoneActions[0].recordingConsent, false); assert.equal(state.phoneActions[0].participantInformed, false); assert.equal(state.actions.length, 0);
  await expect(page.locator(".live-recording")).toHaveCount(0);
});
await test("late completion updates correct archive, native controls and authenticated MP3 download", async (page) => {
  const pending = metadata({ status: "processing", recordingSid: null, channels: null, durationSeconds: null, estimatedCostUsd: null, updatedAt: createdAt });
  const state = await setup(page, { recordings: [pending], archives: [archive(pending)] }); await selectArchive(page);
  await expect(page.locator("#archive-detail")).toContainText("Ses kaydı hazırlanıyor");
  await expect(page.getByRole("button", { name: "MP3 İndir", exact: true })).toHaveCount(0);
  state.refreshCompletes = true;
  await page.getByRole("button", { name: "Kayıt Durumunu Yenile", exact: true }).click();
  await expect(page.locator("#archive-detail audio")).toHaveAttribute("controls", "");
  await expect(page.locator("#archive-detail audio")).toHaveAttribute("src", `/api/phone/recordings/media?sessionId=${id}&channels=2&format=mp3`);
  await expect(page.locator("#archive-detail")).toContainText("Deneme konuşma dökümü.");
  await page.locator("#archive-detail audio").evaluate(async (element) => { element.volume = 0.25; await element.play(); });
  await expect.poll(() => page.locator("#archive-detail audio").evaluate((element) => element.currentTime)).toBeGreaterThan(0);
  await page.locator("#archive-detail audio").evaluate((element) => element.pause());
  assert.equal(await page.locator("#archive-detail audio").evaluate((element) => element.volume), 0.25);
  await page.getByRole("button", { name: "10 sn ileri", exact: true }).click();
  await expect.poll(() => page.locator("#archive-detail audio").evaluate((element) => element.currentTime)).toBeGreaterThan(2);
  await page.getByRole("button", { name: "10 sn geri", exact: true }).click();
  await expect.poll(() => page.locator("#archive-detail audio").evaluate((element) => element.currentTime)).toBe(0);
  const download = page.waitForEvent("download"); await page.getByRole("button", { name: "MP3 İndir", exact: true }).click(); const downloaded = await download; assert.equal(await downloaded.failure(), null); assert.deepEqual(await readFile(await downloaded.path()), syntheticMp3);
  assert.equal(state.mediaReads.at(-1).query.sessionId, id); assert.equal(state.mediaReads.at(-1).headers.authorization, undefined);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("davut.conversation-archive.v1")).records[0]);
  assert.equal(saved.phone.recording.status, "completed"); assert.equal(saved.transcripts.length, 1);
  assert.doesNotMatch(JSON.stringify(saved), /audioBytes|base64|authToken/);
});
await test("legacy Twilio delete requires confirmation; failures preserve playable recording", async (page) => {
  const state = await setup(page, { recordings: [legacyMetadata()], archives: [archive(legacyMetadata())] }); await selectArchive(page);
  page.once("dialog", (dialog) => dialog.dismiss()); await page.getByRole("button", { name: "Ses Kaydını Sil", exact: true }).click(); assert.equal(state.actions.length, 0);
  state.deleteFails = true; page.once("dialog", (dialog) => dialog.accept()); await page.getByRole("button", { name: "Ses Kaydını Sil", exact: true }).click();
  await expect(page.locator("#archive-detail")).toContainText("Twilio kaydı silinemedi"); await expect(page.locator("#archive-detail audio")).toHaveCount(1);
  state.deleteFails = false; page.once("dialog", (dialog) => dialog.accept()); await page.getByRole("button", { name: "Ses Kaydını Sil", exact: true }).click();
  await expect(page.locator("#archive-detail")).toContainText("Ses kaydı Twilio’dan silindi"); await expect(page.locator("#archive-detail audio")).toHaveCount(0);
  assert.equal(state.actions.at(-1).confirmed, true); await expect(page.locator("#archive-detail")).toContainText("Deneme konuşma dökümü.");
});
await test("operator can stop active recording and then delete without hanging up the call", async (page) => {
  const rec = metadata({ status: "in-progress" }); const state = await setup(page, { recordings: [rec], session: active(rec) });
  await expect(page.locator(".live-recording")).toContainText("Ses kaydı alınıyor");
  let stopDialogs = 0;
  const unexpectedDialog = (dialog) => { stopDialogs++; return dialog.dismiss(); };
  page.on("dialog", unexpectedDialog);
  state.stopFails = true;
  await page.getByRole("button", { name: "Ses Kaydını Durdur", exact: true }).click();
  await expect(page.locator(".live-recording")).toContainText("Durdurma doğrulanamadı; ses kaydı sürebilir");
  await expect(page.locator(".live-recording")).toContainText("Görüşmeyi Bitir düğmesini kullanın");
  await expect(page.locator(".live-recording .recording-status")).toHaveText("Ses kaydı alınıyor");
  assert.equal(state.recordings[0].stopped, false);
  state.stopFails = false;
  await page.getByRole("button", { name: "Ses Kaydını Durdur", exact: true }).click();
  assert.equal(stopDialogs, 0, "Revoking consent must stop with one click and no second confirmation");
  page.off("dialog", unexpectedDialog);
  await expect(page.locator(".live-recording")).toContainText("Kayıt durduruldu");
  page.once("dialog", (dialog) => dialog.accept()); await page.getByRole("button", { name: "Ses Kaydını Sil", exact: true }).click();
  await expect(page.locator(".live-recording")).toContainText("Ses kaydı Mac’ten silindi");
  assert.equal(state.phoneActions.some((action) => action.action === "stop"), false); assert.equal(state.session.status, "live");
});
await test("old archives remain unchanged; missing transcripts recover audio without inventing identity", async (page) => {
  const orphan = metadata({ sessionId: "20000000-0000-4000-8000-000000000002" });
  const state = await setup(page, { recordings: [orphan], archives: [archive(null)] }); await selectArchive(page);
  await expect(page.locator("#archive-detail")).toContainText("Ses kaydı yok.");
  await expect(page.locator(".recording-recovery")).toContainText("Dökümden bağımsız ses kayıtları");
  await page.locator(".recording-recovery summary").click(); await expect(page.locator(".recording-recovery audio")).toHaveCount(1);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("davut.conversation-archive.v1")).records[0]); assert.equal(saved.phone.recording, undefined);
  assert.equal(state.phoneActions.length, 0);
});
await test("download errors stay visible and 390/768/1440 layouts remain readable", async (page) => {
  const state = await setup(page, { recordings: [metadata()], archives: [archive()] }); await selectArchive(page);
  state.downloadFails = true; await page.getByRole("button", { name: "MP3 İndir", exact: true }).click();
  await expect(page.locator("#archive-detail")).toContainText("Ses dosyası indirilemedi");
  for (const width of [390, 768, 1440]) {
    const wasWide = await page.evaluate(() => window.matchMedia("(min-width: 1280px)").matches);
    await page.setViewportSize({ width, height: 1000 });
    if (wasWide !== (width >= 1280)) await expect.poll(() => page.locator("#archive").evaluate((element) => element.open)).toBe(width >= 1280);
    if (!(await page.locator("#archive").evaluate((element) => element.open))) await page.locator("#archive > summary").click();
    await selectArchive(page);
    const layout = await page.evaluate(() => ({ overflow: document.documentElement.scrollWidth > innerWidth + 1, small: [...document.querySelectorAll(".recording-card *")].filter((element) => element.getClientRects().length && element.textContent?.trim() && parseFloat(getComputedStyle(element).fontSize) < 14).length }));
    assert.equal(layout.overflow, false); assert.equal(layout.small, 0);
  }
});
await test("local WAV fallback, interrupted recording and folder action are visible", async (page) => {
  const rec = metadata({ format: "wav", partial: true, warning: "FFmpeg bulunamadı; WAV korundu." });
  const state = await setup(page, { recordings: [rec], archives: [archive(rec)] }); await selectArchive(page);
  await expect(page.locator("#archive-detail")).toContainText("Kısmi kayıt");
  await expect(page.locator("#archive-detail")).toContainText("FFmpeg bulunamadı");
  await expect(page.locator("#archive-detail audio")).toHaveAttribute("src", `/api/phone/recordings/media?sessionId=${id}&channels=2&format=wav`);
  await expect(page.getByRole("button", { name: "MP3 İndir", exact: true })).toHaveCount(0);
  await page.locator("#archive-detail audio").evaluate(async (element) => { await element.play(); });
  await expect.poll(() => page.locator("#archive-detail audio").evaluate((element) => element.currentTime)).toBeGreaterThan(0);
  const download = page.waitForEvent("download"); await page.getByRole("button", { name: "WAV İndir", exact: true }).click();
  const downloaded = await download; assert.equal(await downloaded.failure(), null); assert.match(downloaded.suggestedFilename(), /\.wav$/); assert.equal(new URL(downloaded.url()).origin, new URL(baseURL).origin); assert.deepEqual(await readFile(await downloaded.path()), syntheticWav);
  assert.ok(state.mediaReads.some((request) => request.method === "HEAD" && request.query.download === "1" && request.query.format === "wav")); assert.ok(state.mediaReads.some((request) => request.method === "GET" && request.query.download === "1" && request.query.format === "wav"));
  await page.locator("#archive-detail .recording-more > summary").click();
  await page.getByRole("button", { name: "Mac’teki Kayıt Klasörünü Aç", exact: true }).click();
  assert.deepEqual(state.actions.at(-1), { action: "open-folder", sessionId: id });
  assert.equal(state.phoneActions.length, 0);
});
await test("local deletion identifies automatic files and leaves downloaded copies independent", async (page) => {
  const state = await setup(page, { recordings: [metadata()], archives: [archive()] }); await selectArchive(page);
  let prompt = ""; page.once("dialog", (dialog) => { prompt = dialog.message(); return dialog.accept(); });
  await page.getByRole("button", { name: "Ses Kaydını Sil", exact: true }).click();
  assert.match(prompt, /otomatik oluşturulan WAV ve MP3/); assert.match(prompt, /İndirilenler klasörüne aldığınız kopyalar/);
  await expect(page.locator("#archive-detail")).toContainText("Ses kaydı Mac’ten silindi");
  await expect(page.locator("#archive-detail audio")).toHaveCount(0);
  assert.equal(state.actions.at(-1).confirmed, true);
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("davut.conversation-archive.v1")).records[0]);
  assert.equal(stored.phone.recording.storage, "local"); assert.equal(stored.phone.recording.status, "deleted"); assert.equal(stored.transcripts.length, 1);
});
await test("missing local files are reported and never shown as a successful download", async (page) => {
  const rec = metadata({ status: "error", format: null, error: "Yerel ses dosyası bulunamadı." });
  await setup(page, { recordings: [rec], archives: [archive(rec)] }); await selectArchive(page);
  await expect(page.locator("#archive-detail")).toContainText("Yerel ses dosyası bulunamadı");
  await expect(page.locator("#archive-detail audio")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "MP3 İndir", exact: true })).toHaveCount(0);
});
await browser.close(); console.log(JSON.stringify({ passed, failed: failures.length })); if (failures.length) process.exitCode = 1;
