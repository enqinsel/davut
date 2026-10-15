/**
 * Presentation regression checks against the actual application UI.
 * Every API is mocked before navigation, browser storage is isolated, external
 * traffic is blocked, and the only media is an in-memory synthetic WAV fixture.
 */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";

const baseURL = process.env.TEST_BASE_URL || "http://127.0.0.1:3000";
const outputDirectory = new URL("../output/redesign/", import.meta.url);
await mkdir(outputDirectory, { recursive: true });
const browser = await chromium.launch({ channel: "chrome", headless: true });
const failures = [];
const results = [];
const ARCHIVE_KEY = "davut.conversation-archive.v1";
const archiveId = "10000000-0000-4000-8000-000000000001";
const liveId = "20000000-0000-4000-8000-000000000002";
const createdAt = Date.UTC(2026, 9, 15, 9);
const config = {
  ready: true, bridgeAvailable: true, missing: [], allowedNumbers: ["+905321234567"],
  fromNumber: null, limitMinutes: 2, twilioVoicePricePerMinuteUsd: 0.2,
  twilioMediaPricePerMinuteUsd: 0.004, twilioRecordingPricePerMinuteUsd: null,
  openAiPricePerMinuteUsd: 0.05,
};
const turns = [
  { id: "d-1", speaker: "davut", text: "Deniz, selam! Hafta sonu için güzel bir plan var mı?", startMs: 1000, endMs: 7000 },
  { id: "i-1", speaker: "interlocutor", text: "Arkadaşlarla sahilde yürüyüş yapacağız.", startMs: 6000, endMs: 10000 },
  { id: "d-2", speaker: "davut", text: "Harika! Kahve molası da varsa plan tamamdır.", startMs: 11000, endMs: 15000 },
  { id: "i-2", speaker: "interlocutor", text: "Onu da listeye ekledik!", startMs: 16000, endMs: 19000 },
];
const recording = (id, status = "completed") => ({
  storage: "local", fileId: id, format: status === "completed" ? "wav" : null,
  partial: false, warning: null, sessionId: id, requested: true, consentConfirmed: true,
  callSid: `CA${(id === archiveId ? "1" : "2").repeat(32)}`, recordingSid: null,
  status, stopped: false, channels: 2, durationSeconds: status === "completed" ? 74 : null,
  pricePerMinuteUsd: null, estimatedCostUsd: null, error: null, createdAt, updatedAt: createdAt + 74_000,
});
const phoneDetails = {
  phase: "ended", requestedAt: createdAt, answeredAt: createdAt + 1000,
  twilioDurationSeconds: 74, twilioUsageConfirmed: true,
  twilioVoicePricePerMinuteUsd: 0.2, twilioMediaPricePerMinuteUsd: 0.004,
  twilioEstimatedCostUsd: 0.408, openAiPricePerMinuteUsd: 0.05,
};
const archive = {
  id: archiveId, participantName: "Deniz", startedAt: createdAt, endedAt: createdAt + 74_000,
  durationSeconds: 74, sessionType: "phone", voice: "cedar", transcripts: turns,
  usageSeconds: 74, finalUsageConfirmed: true, pricePerMinuteUsd: 0.05,
  estimatedCostUsd: 74 / 60 * 0.05, outcome: "normal", endMessage: "Görüşme tamamlandı.", error: null,
  phone: { ...phoneDetails, recording: recording(archiveId) },
};
function activeSession() {
  return {
    status: "live", message: "Telefon görüşmesi sürüyor.", error: null, sessionId: null,
    startedAt: Date.now() - 72_000, endedAt: null,
    // Deliberately arrive out of order; display must use timestamps and speaker changes.
    transcripts: [turns[3], turns[0], turns[2], turns[1]], commands: [],
    localSessionId: liveId, participantName: "Deniz", sessionType: "phone", voice: "cedar",
    endReason: null, usageSeconds: 72, finalUsageConfirmed: false, micMuted: false,
    playbackBlocked: false, audioOutputReady: true, greetingStatus: "output-observed", greetingError: null,
    limitMinutes: 2, volume: 0.8, audioInputs: [], devicesLoading: false, microphoneError: null,
    disclosureStatus: "not-sent", phone: {
      ...phoneDetails, phase: "speaking", requestedAt: Date.now() - 73_000,
      answeredAt: Date.now() - 72_000, twilioDurationSeconds: 72, twilioUsageConfirmed: false,
      recording: recording(liveId, "in-progress"),
    },
  };
}
const syntheticWav = Buffer.alloc(44 + 8000 * 4 * 3);
syntheticWav.write("RIFF", 0); syntheticWav.writeUInt32LE(syntheticWav.length - 8, 4);
syntheticWav.write("WAVEfmt ", 8); syntheticWav.writeUInt32LE(16, 16);
syntheticWav.writeUInt16LE(1, 20); syntheticWav.writeUInt16LE(2, 22);
syntheticWav.writeUInt32LE(8000, 24); syntheticWav.writeUInt32LE(32000, 28);
syntheticWav.writeUInt16LE(4, 32); syntheticWav.writeUInt16LE(16, 34);
syntheticWav.write("data", 36); syntheticWav.writeUInt32LE(syntheticWav.length - 44, 40);

async function setup(page, live = false) {
  const state = { session: null, mutations: [], unexpected: [] };
  await page.addInitScript(({ archive, key }) => {
    localStorage.setItem(key, JSON.stringify({ version: 1, records: [archive] }));
    window.__redesignMicrophoneRequests = 0;
    const devices = new EventTarget();
    devices.enumerateDevices = async () => [{ kind: "audioinput", deviceId: "demo-headset", label: "Demo Bluetooth kulaklık" }];
    devices.getUserMedia = async () => { window.__redesignMicrophoneRequests++; throw new Error("Presentation test must not open microphone"); };
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: devices });
  }, { archive, key: ARCHIVE_KEY });
  await page.context().route("**/*", async (route) => {
    const request = route.request(); const url = new URL(request.url());
    if (url.origin !== new URL(baseURL).origin) { state.unexpected.push("external request blocked"); return route.abort(); }
    if (url.pathname === "/api/config") return route.fulfill({ json: { apiKeyConfigured: true, model: "gpt-live-1", pricePerMinuteUsd: 0.05, pricingSource: "https://developers.openai.com/api/docs/models/gpt-live-1", pricingVerifiedAt: null } });
    if (url.pathname === "/api/phone") {
      if (request.method() !== "GET") {
        const action = request.postDataJSON(); state.mutations.push(action);
        if (action.action !== "command" || !state.session) { state.unexpected.push("unexpected phone mutation"); return route.abort(); }
        state.session.commands.push({ id: action.commandId, kind: action.kind, content: action.content, status: "accepted", source: "operator", createdAt: Date.now(), message: "API onayı alındı; sesli uygulama dinleyerek doğrulanmalıdır." });
      }
      return route.fulfill({ json: { config, session: state.session } });
    }
    if (url.pathname === "/api/phone/recordings" && request.method() === "GET") return route.fulfill({ json: { recordings: [archive.phone.recording, ...(state.session ? [state.session.phone.recording] : [])] } });
    if (url.pathname === "/api/phone/recordings/media" && ["GET", "HEAD"].includes(request.method())) {
      const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers().range || "");
      const start = range ? Number(range[1]) : 0;
      const end = range?.[2] ? Math.min(Number(range[2]), syntheticWav.length - 1) : syntheticWav.length - 1;
      return route.fulfill({ status: range ? 206 : 200, contentType: "audio/wav", body: request.method() === "HEAD" ? Buffer.alloc(0) : syntheticWav.subarray(start, end + 1), headers: {
        "Accept-Ranges": "bytes", "Content-Length": String(end - start + 1),
        ...(range ? { "Content-Range": `bytes ${start}-${end}/${syntheticWav.length}` } : {}),
      } });
    }
    if (url.pathname.startsWith("/api/")) { state.unexpected.push("unmocked API request blocked"); return route.abort(); }
    return route.continue();
  });
  await page.goto(baseURL);
  await expect(page.getByRole("heading", { name: "Davut Control Center", exact: true })).toBeVisible();
  await expect(page.getByTestId("archive-count")).toHaveText("1 görüşme");
  if (live) {
    await page.getByRole("button", { name: "Telefon", exact: true }).click();
    await page.locator("#person-name").fill("Deniz");
    await page.locator("#phone").fill("+905321234567");
    await page.locator("#mission").fill("Deniz ile samimi bir sohbet başlat. Hafta sonu planlarını sor.");
    state.session = activeSession();
    // The ordinary focus refresh discovers our simulated call; a settings button
    // can legitimately disappear if the number-field debounce discovers it first.
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.locator(".status-name")).toHaveText("Görüşme sürüyor");
  }
  return state;
}

async function assertPresentation(page) {
  await page.evaluate(() => document.fonts.ready);
  const measurement = await page.evaluate(() => {
    const small = [];
    const visible = (element) => !element.closest(".sr-only,[hidden]") && element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible";
    const walker = document.createTreeWalker(document.querySelector(".app-shell"), NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const element = walker.currentNode.parentElement;
      if (!element || !walker.currentNode.textContent.trim() || !visible(element) || element.matches("script,style,option")) continue;
      if (parseFloat(getComputedStyle(element).fontSize) < 14) small.push(element.className || element.tagName);
    }
    for (const element of document.querySelectorAll(".app-shell input,.app-shell select,.app-shell textarea")) {
      if (visible(element) && parseFloat(getComputedStyle(element).fontSize) < 14) small.push(element.id);
    }
    return { small, overflow: document.documentElement.scrollWidth > innerWidth, microphoneRequests: window.__redesignMicrophoneRequests };
  });
  assert.deepEqual(measurement.small, [], "All visible copy and inputs retain minimum 14px type");
  assert.equal(measurement.overflow, false, "No horizontal page overflow");
  assert.equal(measurement.microphoneRequests, 0, "No microphone capture");
}

// Secondary information remains available through real disclosure controls.
// Open only the ancestors of the field being exercised, never every panel.
async function reveal(locator) {
  let closed = locator.locator("xpath=ancestor::details[not(@open)]");
  while (await closed.count()) {
    await closed.first().locator(":scope > summary").click();
    closed = locator.locator("xpath=ancestor::details[not(@open)]");
  }
}

async function assertCompactDesktop(page, height) {
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await page.evaluate(() => document.fonts.ready);
  const report = await page.evaluate(() => {
    const bounds = (element) => {
      const box = element.getBoundingClientRect();
      const x = box.x + box.width / 2; const y = box.y + box.height / 2;
      const hit = document.elementFromPoint(x, y);
      return { x: box.x, y: box.y, width: box.width, bottom: box.bottom, height: box.height, unobscured: !!hit && (hit === element || element.contains(hit)) };
    };
    const chrome = document.querySelector(".window-chrome");
    const active = !!document.querySelector(".active-setup-summary");
    return {
      shell: bounds(document.querySelector(".app-shell")), viewportWidth: innerWidth, viewportHeight: innerHeight,
      pageHeight: document.documentElement.scrollHeight, pageWidth: document.documentElement.scrollWidth,
      background: getComputedStyle(document.body).backgroundColor,
      fakeChromeVisible: !!chrome && chrome.getClientRects().length > 0 && getComputedStyle(chrome).display !== "none",
      instruction: bounds(document.querySelector("#instruction")),
      send: bounds(document.querySelector(".send-button")),
      end: bounds(document.querySelector(".end-button")),
      active,
      start: active ? null : bounds(document.querySelector("#setup button[type=submit]")),
      setupSummary: active ? bounds(document.querySelector("#setup > summary")) : null,
      recordingStop: active ? bounds(document.querySelector('.live-recording [aria-label="Ses Kaydını Durdur"]')) : null,
      transcriptHeight: document.querySelector(".transcript-scroll").clientHeight,
      transcriptEntries: document.querySelectorAll(".transcript-entry").length,
    };
  });
  assert.equal(report.fakeChromeVisible, false, "The application must not render decorative macOS window chrome");
  assert.ok(Math.abs(report.shell.x) <= 1 && Math.abs(report.shell.y) <= 1, "Application begins at the viewport edge without presentation padding");
  assert.ok(report.shell.width >= report.viewportWidth - 1, "Application uses the full viewport width");
  const channels = report.background.match(/[\d.]+/g)?.slice(0, 3).map(Number) ?? [];
  assert.ok(channels.length === 3 && Math.max(...channels) < 90, `Body must use a dark application background, received ${report.background}`);
  assert.ok(report.pageHeight <= height + 120, `Default desktop dashboard should stay close to one screen (${report.pageHeight}px at ${height}px)`);
  assert.ok(report.pageWidth <= report.viewportWidth, "Compact desktop must not overflow horizontally");
  const minimumTranscriptHeight = report.transcriptEntries ? 160 : 120;
  assert.ok(report.transcriptHeight >= minimumTranscriptHeight, `Live transcript must retain readable space (${report.transcriptHeight}px, expected at least ${minimumTranscriptHeight}px)`);
  const controls = { instruction: report.instruction, send: report.send, end: report.end,
    ...(report.active ? { setupSummary: report.setupSummary, recordingStop: report.recordingStop } : { start: report.start }),
  };
  for (const [name, box] of Object.entries(controls)) {
    assert.ok(box.height >= (name === "instruction" ? 44 : 40), `${name} retains a usable target size`);
    assert.ok(box.y >= 0 && box.bottom <= height, `${name} must be available above the desktop fold: ${JSON.stringify(box)}`);
    assert.equal(box.unobscured, true, `${name} must not be hidden behind a scroll container or sticky overlay`);
  }
  await assertPresentation(page);
}

async function screenshot(page, width, state) {
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await page.locator(".setup-fields").evaluateAll((elements) => elements.forEach((element) => { element.scrollTop = 0; }));
  await page.screenshot({ path: new URL(`davut-${width}-${state}.png`, outputDirectory).pathname, fullPage: true, animations: "disabled" });
  await page.screenshot({ path: new URL(`davut-${width}-${state}-viewport.png`, outputDirectory).pathname, animations: "disabled" });
}

async function test(name, viewport, run) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await run(page);
    assert.deepEqual(errors, [], "No uncaught UI errors");
    results.push(name); console.log(`PASS (redesign simulation): ${name}`);
  } catch (error) { failures.push(name); console.error(`FAIL (redesign simulation): ${name}\n${error.stack || error}`); }
  finally { await context.close(); }
}

try {
  for (const height of [900, 800]) {
    await test(`full-width desktop keeps essential controls above the fold at 1440×${height}`, { width: 1440, height }, async (page) => {
      const state = await setup(page);
      await assertCompactDesktop(page, height);
      await screenshot(page, 1440, `compact-${height}-ready`);
      await page.getByRole("button", { name: "Telefon", exact: true }).click();
      await page.locator("#person-name").fill("Deniz");
      await page.locator("#phone").fill("+905321234567");
      await page.locator("#mission").fill("Hafta sonu planları hakkında samimi bir sohbet başlat.");
      await assertCompactDesktop(page, height);
      await page.locator(".setup-fields").evaluate((element) => { element.scrollTop = element.scrollHeight; });
      await assertCompactDesktop(page, height);
      state.session = activeSession();
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(page.locator(".status-name")).toHaveText("Görüşme sürüyor");
      await expect(page.locator(".time-value")).toContainText("01:");
      await assertCompactDesktop(page, height);
      await expect(page.locator("#setup")).not.toHaveAttribute("open", "");
      await expect(page.locator(".active-setup-summary")).toContainText("Deniz");
      await reveal(page.locator("#person-name"));
      for (const selector of ["#person-name", "#phone", "#mission", "#voice", "#setup button[type=submit]"]) await expect(page.locator(selector)).toBeDisabled();
      await page.locator("#setup > summary").click();
      await assertCompactDesktop(page, height);
      await screenshot(page, 1440, `compact-${height}-active`);
      assert.deepEqual(state.mutations, []); assert.deepEqual(state.unexpected, []);
    });
  }
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 768, height: 1024 }, { width: 390, height: 844 }]) {
    await test(`all setup, usage and audio controls remain available at ${viewport.width}px`, viewport, async (page) => {
      const state = await setup(page);
      await assertPresentation(page); await screenshot(page, viewport.width, "ready");
      for (const selector of ["#person-name", "#phone", "#mission", "#voice", "#limit", "#microphone", "#volume", "#instruction", "#usage-summary", ".cost-metric"]) {
        await reveal(page.locator(selector));
        await expect(page.locator(selector)).toBeVisible();
      }
      await expect(page.getByRole("button", { name: "Tarayıcıda Test Et", exact: true })).toBeEnabled();
      await expect(page.getByRole("combobox", { name: "Yönlendirme türü" })).toBeVisible();
      await reveal(page.getByTestId("archive-usage"));
      await expect(page.getByTestId("archive-cost")).toBeVisible();
      await expect(page.getByTestId("archive-cost")).toContainText("USD");
      await expect(page.getByTestId("archive-twilio-cost")).toContainText("Twilio");
      await assertPresentation(page);
      await page.getByRole("button", { name: "Telefon", exact: true }).click();
      for (const selector of ["#participant-informed", "#record-audio", "#phone-integration-note"]) { await reveal(page.locator(selector)); await expect(page.locator(selector)).toBeVisible(); }
      await expect(page.locator("#record-audio")).not.toBeChecked();
      await page.locator("#record-audio").check();
      await expect(page.locator("#recording-consent")).toBeDisabled();
      await expect(page.locator("#limit")).toHaveValue("2");
      await expect(page.getByRole("button", { name: "Telefonla Ara", exact: true })).toBeDisabled();
      assert.deepEqual(state.mutations, []); assert.deepEqual(state.unexpected, []);
      await assertPresentation(page);
    });
    await test(`chronological conversation, operator, archive and recording at ${viewport.width}px`, viewport, async (page) => {
      const state = await setup(page, true);
      await expect(page.locator(".status-name")).toHaveText("Görüşme sürüyor");
      await expect(page.locator(".transcript-scroll[role=log]")).toHaveCount(1);
      await expect(page.locator(".transcript-entry")).toHaveCount(4);
      assert.deepEqual(await page.locator(".transcript-entry p").allTextContents(), turns.map((turn) => turn.text));
      assert.deepEqual(await page.locator(".transcript-entry").evaluateAll((elements) => elements.map((element) => element.classList.contains("davut") ? "davut" : "interlocutor")), turns.map((turn) => turn.speaker));
      await expect(page.locator(".transcript-entry time")).toHaveText(["00:01", "00:06", "00:11", "00:16"]);
      await expect(page.getByRole("button", { name: "Görüşmeyi Bitir", exact: true })).toBeEnabled();
      await expect(page.getByTestId("twilio-estimate")).toContainText("USD");
      await expect(page.locator(".cost-metric")).toContainText("0,0600");
      await expect(page.locator(".live-recording")).toContainText("Ses kaydı alınıyor");
      await page.locator("#instruction").fill("Sohbeti hafta sonu planlarıyla sürdür.");
      await page.getByRole("button", { name: "Gönder", exact: true }).click();
      await expect(page.locator(".command-status")).toContainText("Oturuma iletildi");
      assert.equal(state.mutations.length, 1); assert.equal(state.mutations[0].kind, "commentary");
      if (!await page.locator("#archive").evaluate((element) => element.open)) await page.locator("#archive > summary").click();
      await page.locator(".archive-record").first().click();
      await assertPresentation(page); await screenshot(page, viewport.width, "active-archive");
      await expect(page.locator("#archive-detail audio")).toHaveAttribute("controls", "");
      await reveal(page.locator("#archive-detail .archive-metadata"));
      await expect(page.locator("#archive-detail")).toContainText("Tahmini OpenAI maliyeti");
      await expect(page.locator("#archive-detail")).toContainText("Tahmini Twilio maliyeti");
      await reveal(page.locator("#archive-detail .archive-transcript"));
      await expect(page.locator("#archive-detail .archived-fragment")).toHaveCount(4);
      await expect(page.getByRole("button", { name: "WAV İndir", exact: true })).toBeVisible();
      await reveal(page.locator("#archive-detail").getByRole("button", { name: "Mac’teki Kayıt Klasörünü Aç", exact: true, includeHidden: true }));
      await expect(page.locator("#archive-detail").getByRole("button", { name: "Mac’teki Kayıt Klasörünü Aç", exact: true })).toBeVisible();
      await assertPresentation(page);
      const archivedAudio = page.locator("#archive-detail audio");
      await page.getByRole("button", { name: "Ses kaydını oynat", exact: true }).click();
      await expect.poll(() => archivedAudio.evaluate((element) => element.currentTime)).toBeGreaterThan(0.25);
      await page.getByRole("button", { name: "Ses kaydını duraklat", exact: true }).click();
      assert.equal(await archivedAudio.evaluate((element) => element.paused), true);
      await expect(page.getByRole("button", { name: "Ses kaydını oynat", exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Kayıt sesini kapat", exact: true }).click();
      assert.equal(await archivedAudio.evaluate((element) => element.muted), true);
      await page.getByRole("button", { name: "Kayıt sesini aç", exact: true }).click();
      assert.equal(await archivedAudio.evaluate((element) => element.muted), false);
      assert.ok(await archivedAudio.evaluate((element) => element.volume) > 0);
      await expect(page.getByRole("slider", { name: "Kayıt ses düzeyi", exact: true })).toHaveValue("1");
      await page.getByRole("slider", { name: "Kayıt ses düzeyi", exact: true }).focus();
      await page.keyboard.press("Home");
      await expect.poll(() => archivedAudio.evaluate((element) => element.volume)).toBe(0);
      await expect(page.getByRole("slider", { name: "Kayıt ses düzeyi", exact: true })).toHaveValue("0");
      await page.keyboard.press("End");
      await expect.poll(() => archivedAudio.evaluate((element) => element.volume)).toBe(1);
      await expect(page.getByRole("slider", { name: "Kayıt ses düzeyi", exact: true })).toHaveValue("1");
      await expect.poll(async () => Number(await page.getByRole("slider", { name: "Ses kaydı konumu", exact: true }).inputValue())).toBeGreaterThan(0);
      await page.getByRole("slider", { name: "Ses kaydı konumu", exact: true }).focus();
      await page.keyboard.press("Home");
      await expect.poll(() => archivedAudio.evaluate((element) => element.currentTime)).toBe(0);
      await page.getByRole("button", { name: "10 sn ileri", exact: true }).click();
      await expect.poll(() => archivedAudio.evaluate((element) => element.currentTime)).toBeGreaterThan(2);
      await page.getByRole("button", { name: "10 sn geri", exact: true }).click();
      await expect.poll(() => archivedAudio.evaluate((element) => element.currentTime)).toBe(0);
      await assertPresentation(page); await screenshot(page, viewport.width, "active-expanded");

      // A merged log must keep the reader's position when older speech is inspected.
      state.session.transcripts = Array.from({ length: 36 }, (_, index) => ({ id: `long-${index}`, speaker: index % 2 ? "interlocutor" : "davut", text: `Deneme konuşma sırası ${index + 1}. Bu metin yalnızca otomatik görünüm testine aittir.`, startMs: index * 1000, endMs: index * 1000 + 800 }));
      await expect(page.locator(".transcript-entry")).toHaveCount(36);
      const scroll = page.locator(".transcript-scroll");
      await scroll.evaluate((element) => { element.scrollTop = 0; element.dispatchEvent(new Event("scroll")); });
      await expect(page.locator(".follow-button")).toBeVisible();
      state.session.transcripts.push({ id: "late", speaker: "davut", text: "Yeni gelen cümle.", startMs: 38000, endMs: 39000 });
      await expect(page.locator(".transcript-entry")).toHaveCount(37);
      assert.equal(await scroll.evaluate((element) => element.scrollTop), 0);
      await page.locator(".follow-button").click();
      await expect.poll(() => scroll.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(70);
      assert.deepEqual(state.unexpected, []);
    });
  }
} finally { await browser.close(); }
console.log(JSON.stringify({ passed: results.length, failures, screenshots: outputDirectory.pathname }, null, 2));
if (failures.length) process.exitCode = 1;
