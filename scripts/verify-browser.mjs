/**
 * Browser/UI integration tests with a SIMULATED GPT-Live protocol.
 * No microphone, audio, API credential, or external API is used by this suite.
 * Start the app first, then: node scripts/verify-browser.mjs
 * Real Turkish speech, model access, hardware and billing still require a manual test.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";

const baseURL = process.env.TEST_BASE_URL || "http://127.0.0.1:3000";
const browser = await chromium.launch({ channel: "chrome", headless: true });
const failures = [];
const results = [];
const readabilityResults = [];

async function test(name, run) {
  const context = await browser.newContext();
  const page = await context.newPage();
  // Browser regressions never contact the phone bridge, even if it is configured.
  await page.route("**/api/phone", (route) => route.request().method() === "GET" ? route.fulfill({ json: {
    config: { ready: false, bridgeAvailable: false, missing: ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_ALLOWED_NUMBERS"], allowedNumbers: [], fromNumber: null, limitMinutes: 2, openAiPricePerMinuteUsd: 0.05, twilioVoicePricePerMinuteUsd: null, twilioMediaPricePerMinuteUsd: null }, session: null,
  } }) : route.abort());
  await page.route("**/api/phone/recordings", (route) => route.request().method() === "GET" ? route.fulfill({ json: { recordings: [] } }) : route.abort());
  await page.route("**/api/phone/recordings/media**", (route) => route.abort());
  await page.route("https://api.twilio.com/**", (route) => route.abort());
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await run(page);
    assert.deepEqual(errors, [], "No uncaught browser errors");
    results.push(name);
    console.log(`PASS (simulated): ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(`FAIL (simulated): ${name}\n${error.stack || error}`);
  } finally {
    await context.close();
  }
}

async function installMediaHarness(page, mode = "working") {
  await page.addInitScript(({ mode }) => {
    const state = {
      mode,
      sent: [],
      peers: [],
      tracks: [],
      microphoneRequests: 0,
      pendingMicrophones: [],
      playbackBlocked: mode === "autoplay-blocked",
      playbackRequests: 0,
    };
    class FakeTrack extends EventTarget {
      kind = "audio";
      enabled = true;
      readyState = "live";
      stop() { this.readyState = "ended"; }
    }
    class FakeStream {
      constructor(tracks) { this.tracks = tracks; }
      getTracks() { return this.tracks; }
      getAudioTracks() { return this.tracks.filter((track) => track.kind === "audio"); }
    }
    class FakeChannel extends EventTarget {
      readyState = "connecting";
      label = "oai-events";
      send(raw) {
        if (this.readyState !== "open") throw new Error("Mock data channel is not open");
        state.sent.push(JSON.parse(raw));
      }
      close() {
        this.readyState = "closed";
        this.dispatchEvent(new Event("close"));
      }
    }
    class FakePeer extends EventTarget {
      connectionState = "new";
      iceGatheringState = "complete";
      localDescription = null;
      constructor() { super(); state.peers.push(this); }
      addTrack() {}
      createDataChannel(label) {
        this.channel = new FakeChannel();
        this.channel.label = label;
        return this.channel;
      }
      async createOffer() {
        return { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=SIMULATED-TEST\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" };
      }
      async setLocalDescription(description) { this.localDescription = description; }
      async setRemoteDescription(description) {
        this.remoteDescription = description;
        this.connectionState = "connected";
        this.channel.readyState = "open";
        this.channel.dispatchEvent(new Event("open"));
        this.dispatchEvent(new Event("connectionstatechange"));
        if (state.mode !== "output-pending") {
          const event = new Event("track");
          Object.defineProperty(event, "track", { value: new FakeTrack() });
          this.dispatchEvent(event);
        }
      }
      close() {
        this.connectionState = "closed";
        this.dispatchEvent(new Event("connectionstatechange"));
      }
    }
    const makeStream = () => {
      const track = new FakeTrack();
      state.tracks.push(track);
      return new FakeStream([track]);
    };
    const mediaDevices = new EventTarget();
    mediaDevices.enumerateDevices = async () => state.mode === "no-mic" ? [] : [
      { kind: "audioinput", deviceId: "test-headset", label: "Bluetooth test kulaklığı" },
      { kind: "audiooutput", deviceId: "test-output", label: "Test hoparlörü" },
    ];
    mediaDevices.getUserMedia = async () => {
      state.microphoneRequests += 1;
      if (state.mode === "no-mic") throw new DOMException("No simulated input", "NotFoundError");
      if (state.mode === "permission-pending") return new Promise((resolve) => state.pendingMicrophones.push(() => resolve(makeStream())));
      return makeStream();
    };
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: mediaDevices });
    Object.defineProperty(window, "RTCPeerConnection", { configurable: true, value: FakePeer });
    Object.defineProperty(window, "MediaStream", { configurable: true, value: FakeStream });
    Object.defineProperty(HTMLMediaElement.prototype, "srcObject", {
      configurable: true,
      get() { return this.__testSource ?? null; },
      set(value) { this.__testSource = value; },
    });
    HTMLMediaElement.prototype.play = async function () {
      state.playbackRequests += 1;
      if (state.playbackBlocked) throw new DOMException("Simulated autoplay restriction", "NotAllowedError");
      if (state.mode === "play-pending") return new Promise(() => {});
    };
    HTMLMediaElement.prototype.pause = function () {};
    window.__voiceHarness = {
      state,
      emit(event) {
        const channel = state.peers.at(-1)?.channel;
        if (!channel) throw new Error("No mock data channel");
        channel.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
      },
      resolveMicrophones() { state.pendingMicrophones.splice(0).forEach((resolve) => resolve()); },
      loseChannel() { state.peers.at(-1).channel.close(); },
      outputTrack() {
        const event = new Event("track");
        Object.defineProperty(event, "track", { value: new FakeTrack() });
        state.peers.at(-1).dispatchEvent(event);
      },
      snapshot() {
        return {
          sent: state.sent,
          microphoneRequests: state.microphoneRequests,
          playbackRequests: state.playbackRequests,
          tracks: state.tracks.map((track) => ({ enabled: track.enabled, readyState: track.readyState })),
          peers: state.peers.map((peer) => ({ connectionState: peer.connectionState, channelState: peer.channel?.readyState })),
        };
      },
    };
  }, { mode });
}

const emit = (page, event) => page.evaluate((event) => window.__voiceHarness.emit(event), event);
const snapshot = (page) => page.evaluate(() => window.__voiceHarness.snapshot());

// Scenarios below exercise the actual rendered React app and browser transport.
// API route security/validation and controller protocol rules have separate tests.
async function setup(page, { key = true, mode = "working", rate = 0.05 } = {}) {
  await installMediaHarness(page, mode);
  const requests = [];
  await page.route("https://api.openai.com/**", (route) => route.abort());
  await page.route("**/api/config", (route) => route.fulfill({
    json: {
      apiKeyConfigured: key,
      model: "gpt-live-1",
      pricePerMinuteUsd: rate,
      pricingSource: "https://developers.openai.com/api/docs/models/gpt-live-1",
      pricingVerifiedAt: "2026-10-13",
    },
  }));
  await page.route("**/api/live/session", async (route) => {
    requests.push(route.request().postDataJSON());
    await route.fulfill({ status: 201, json: {
      session: { id: "live_simulated_browser_test" },
      transport: { type: "webrtc", sdp: "SIMULATED-ANSWER" },
    } });
  });
  await page.goto(baseURL);
  await expect(page.getByRole("button", { name: "Tarayıcıda Test Et", exact: true })).toBeEnabled();
  return requests;
}

async function fillMission(page) {
  await page.locator("#person-name").fill("Test Katılımcısı");
  await page.locator("#mission").fill("Türkçe sohbet et. Hafta sonu için sakin bir plan öner.");
}

async function connectWithoutStarting(page) {
  await fillMission(page);
  await page.getByRole("button", { name: "Tarayıcıda Test Et", exact: true }).click();
  await expect.poll(async () => (await snapshot(page)).peers.at(-1)?.channelState).toBe("open");
}

async function startLive(page) {
  await connectWithoutStarting(page);
  await emit(page, { type: "session.started", event_id: "started_test", session: { id: "live_simulated_browser_test" } });
  await expect(page.locator(".status-name")).toHaveText("Bağlantı hazır");
  await expect.poll(async () => (await snapshot(page)).sent.filter((event) => event.type === "session.instructions.append").length).toBe(1);
}

const ARCHIVE_KEY = "davut.conversation-archive.v1";
const storedArchive = (page) => page.evaluate((key) => JSON.parse(localStorage.getItem(key) || "null"), ARCHIVE_KEY);

function archiveFixture(id, overrides = {}) {
  return {
    id, participantName: id, startedAt: Date.UTC(2026, 9, 13, 10), endedAt: Date.UTC(2026, 9, 13, 10, 1),
    durationSeconds: 60, sessionType: "browser", voice: "cedar", transcripts: [], usageSeconds: 60,
    finalUsageConfirmed: true, pricePerMinuteUsd: 0.05, estimatedCostUsd: 0.05,
    outcome: "normal", endMessage: "Görüşme sona erdi.", error: null, ...overrides,
  };
}

async function seedArchive(page, records) {
  const raw = JSON.stringify({ version: 1, records });
  await page.evaluate(({ key, raw }) => localStorage.setItem(key, raw), { key: ARCHIVE_KEY, raw });
  await page.reload();
  return raw;
}

async function openArchive(page) {
  if (!await page.locator("#archive").evaluate((element) => element.open)) {
    await page.locator("#archive > summary").click();
  }
}

async function reveal(locator) {
  let closed = locator.locator("xpath=ancestor::details[not(@open)]");
  while (await closed.count()) {
    await closed.first().locator(":scope > summary").click();
    closed = locator.locator("xpath=ancestor::details[not(@open)]");
  }
}

async function finishConversation(page, id = "finished_test", seconds = 18) {
  await page.getByRole("button", { name: "Görüşmeyi Bitir", exact: true }).click();
  await emit(page, { type: "session.closed", event_id: id, reason: "close_requested", usage: { seconds } });
  await expect(page.locator(".status-name")).toHaveText("Hazır");
  await openArchive(page);
}

// Inspect rendered app text, including native controls, placeholders and options.
// Screen-reader-only content is not visually rendered; browser/dev overlays are
// outside the app. Disabled text still has the same minimum font requirement.
async function assertReadability(page, viewport, state) {
  await page.evaluate(() => document.fonts.ready);
  const report = await page.evaluate(() => {
    const samples = [];
    const unsupportedContrast = [];
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    const color = (value) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = value;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b, alpha] = context.getImageData(0, 0, 1, 1).data;
      return [r, g, b, alpha / 255];
    };
    const over = (foreground, background) => [
      ...foreground.slice(0, 3).map((channel, index) => channel * foreground[3] + background[index] * (1 - foreground[3])), 1,
    ];
    const luminance = (rgb) => rgb.slice(0, 3).reduce((sum, channel, index) => {
      const srgb = channel / 255;
      const linear = srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
      return sum + linear * [0.2126, 0.7152, 0.0722][index];
    }, 0);
    const isVisible = (element) => {
      if (element.closest(".sr-only,[hidden]")) return false;
      if (!element.getClientRects().length) return false;
      for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
        const style = getComputedStyle(ancestor);
        if (style.visibility !== "visible" || style.display === "none" || Number(style.opacity) === 0) return false;
      }
      return true;
    };
    const inspect = (element, value, pseudo = null, visibilitySource = element) => {
      if (!isVisible(visibilitySource) || !value.trim()) return;
      const style = getComputedStyle(element, pseudo);
      const ancestors = [];
      for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) ancestors.unshift(ancestor);
      let background = [255, 255, 255, 1];
      let opacity = 1;
      let scale = 1;
      let hasBackgroundImage = false;
      for (const ancestor of ancestors) {
        const ancestorStyle = getComputedStyle(ancestor);
        background = over(color(ancestorStyle.backgroundColor), background);
        opacity *= Number(ancestorStyle.opacity);
        hasBackgroundImage ||= ancestorStyle.backgroundImage !== "none";
        if (ancestorStyle.transform !== "none") {
          const matrix = new DOMMatrixReadOnly(ancestorStyle.transform);
          scale *= Math.min(Math.hypot(matrix.a, matrix.b), Math.hypot(matrix.c, matrix.d));
        }
        if (ancestorStyle.scale !== "none") {
          scale *= Math.min(...ancestorStyle.scale.split(" ").map(Number));
        }
        scale *= Number.parseFloat(ancestorStyle.zoom) || 1;
      }
      const foreground = color(style.color);
      foreground[3] *= opacity * (pseudo ? Number(style.opacity) : 1);
      const paintedForeground = over(foreground, background);
      const luminances = [luminance(paintedForeground), luminance(background)].sort((a, b) => a - b);
      const ratio = (luminances[1] + 0.05) / (luminances[0] + 0.05);
      const fontSize = Number.parseFloat(style.fontSize);
      const effectiveSize = fontSize * scale;
      const requiredContrast = effectiveSize >= 24 || (effectiveSize >= 18.667 && Number(style.fontWeight) >= 700) ? 3 : 4.5;
      const disabled = !!visibilitySource.closest(":disabled,[aria-disabled=true]");
      const label = `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""}${pseudo || ""}: ${value.trim().slice(0, 100)}`;
      if (hasBackgroundImage && !disabled) unsupportedContrast.push(label);
      samples.push({ label, fontSize, effectiveSize, ratio, requiredContrast, contrastChecked: !disabled && !hasBackgroundImage });
    };
    const root = document.querySelector(".app-shell");
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const element = node.parentElement;
      if (element && !element.matches("script,style,option")) inspect(element, node.textContent);
    }
    for (const control of root.querySelectorAll("input:not([type=range]),textarea,select")) {
      inspect(control, control.value || control.placeholder || "Form alanı");
      if (control.placeholder) inspect(control, control.placeholder, "::placeholder");
      if (control.matches("select")) {
        for (const option of control.options) inspect(option, option.textContent, null, control);
      }
    }
    const main = document.querySelector("main").getBoundingClientRect();
    const setup = document.querySelector(".setup-panel").getBoundingClientRect();
    const conversation = document.querySelector(".conversation-panel").getBoundingClientRect();
    return {
      samples,
      unsupportedContrast,
      scrollWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
      mainWidth: main.width,
      setupWidth: setup.width,
      conversationWidth: conversation.width,
      archiveWidth: document.querySelector("#archive").getBoundingClientRect().width,
      headings: [...document.querySelectorAll("h1,h2")].map((element) => ({ tag: element.tagName, size: Number.parseFloat(getComputedStyle(element).fontSize) })),
    };
  });
  assert.ok(report.samples.length >= 70, "Readability scan must cover the rendered dashboard text");
  assert.deepEqual(report.samples.filter(({ fontSize, effectiveSize }) => fontSize < 14 || effectiveSize < 14), [], `${viewport.width}px ${state}: every visible text/control/placeholder/option must be at least 14px, including scaling`);
  assert.deepEqual(report.samples.filter(({ contrastChecked, ratio, requiredContrast }) => contrastChecked && ratio < requiredContrast), [], `${viewport.width}px ${state}: enabled text must meet WCAG AA contrast`);
  assert.deepEqual(report.unsupportedContrast, [], "Text backgrounds must be measurable for the contrast check");
  assert.ok(report.scrollWidth <= report.viewportWidth, `${viewport.width}px ${state}: no horizontal page overflow (${report.scrollWidth}px)`);
  assert.ok(report.headings.every(({ tag, size }) => tag === "H1" ? size >= 28 && size <= 32 : size >= 17 && size <= 20), "Headings must follow the requested type hierarchy");
  if (viewport.width === 1440) {
    assert.ok(report.mainWidth >= 1250, `Desktop content should use available width inside the application frame, received ${report.mainWidth}px`);
    assert.ok(report.setupWidth >= 300, `Desktop mission panel must be comfortably readable, received ${report.setupWidth}px`);
    assert.ok(report.conversationWidth >= 540, "Three-column layout must retain usable live conversation width");
    assert.ok(report.conversationWidth > report.setupWidth * 1.5, "Live conversation should receive more space than mission setup");
    assert.ok(report.archiveWidth >= 260, "Desktop archive must remain readable");
  } else {
    assert.ok(report.setupWidth >= viewport.width - 160, "Responsive mission panel must use the available width");
    assert.ok(report.conversationWidth >= viewport.width - 160, "Responsive transcript panel must use the available width");
  }
  const minimumFont = Math.min(...report.samples.map(({ effectiveSize }) => effectiveSize));
  const minimumContrast = Math.min(...report.samples.filter(({ contrastChecked }) => contrastChecked).map(({ ratio }) => ratio));
  readabilityResults.push({ width: viewport.width, state, textSamples: report.samples.length, minimumFont, minimumContrast: Number(minimumContrast.toFixed(2)) });
}

async function captureLayout(page, viewport, suffix = "") {
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await page.screenshot({ path: `/tmp/davut-tr-${viewport.width}${suffix}.png`, fullPage: true, animations: "disabled" });
  await page.screenshot({ path: `/tmp/davut-tr-${viewport.width}${suffix}-viewport.png`, animations: "disabled" });
}

try {
  await test("actual same-origin local config route is accessible without exposing credentials", async (page) => {
    await installMediaHarness(page);
    // This scenario deliberately exercises the real local GET route only.
    // Session creation remains blocked, and getUserMedia stays simulated.
    await page.route("**/api/live/session", (route) => route.abort());
    await page.route("https://api.openai.com/**", (route) => route.abort());
    const responsePromise = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/config");
    await page.goto(baseURL);
    const response = await responsePromise;
    assert.equal(response.status(), 200);
    const config = await response.json();
    assert.equal(typeof config.apiKeyConfigured, "boolean");
    assert.equal(config.model, "gpt-live-1");
    assert.deepEqual(Object.keys(config).sort(), ["apiKeyConfigured", "model", "pricePerMinuteUsd", "pricingSource", "pricingVerifiedAt"].sort());
    await expect(page.locator(".workspace-footer")).not.toContainText("Ayarlara erişilemiyor");
    assert.equal((await snapshot(page)).microphoneRequests, 0);
  });

  await test("missing key gives setup guidance without microphone capture or session creation", async (page) => {
    const requests = await setup(page, { key: false });
    await expect(page.locator(".workspace-footer")).toContainText("API anahtarı tanımlı değil");
    await expect(page.getByText("Twilio kurulumu gerekli", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Telefon", exact: true }).click();
    await expect(page.getByRole("button", { name: /Telefonla Ara/ })).toBeDisabled();
    await page.getByRole("button", { name: "Tarayıcı", exact: true }).click();
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.screenshot({ path: "/tmp/davut-desktop-test.png", fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: "/tmp/davut-mobile-test.png", fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, "Mobile view must not overflow horizontally");
    await page.setViewportSize({ width: 1280, height: 900 });
    await fillMission(page);
    await page.getByRole("button", { name: "Tarayıcıda Test Et", exact: true }).click();
    await expect(page.locator(".error-message")).toContainText("API anahtarınızı");
    assert.equal((await snapshot(page)).microphoneRequests, 0);
    assert.equal(requests.length, 0);
    await expect(page.locator(".status-name")).toHaveText("Hazır");
  });

  await test("a failed local config request shows Turkish guidance instead of a native English network error", async (page) => {
    await installMediaHarness(page);
    await page.route("**/api/config", (route) => route.abort("failed"));
    await page.route("**/api/live/session", (route) => route.abort());
    await page.route("https://api.openai.com/**", (route) => route.abort());
    await page.goto(baseURL);
    await expect(page.locator(".setup-notice")).toContainText("Yerel ayarlar okunamadı. Sunucunun çalıştığını kontrol edip sayfayı yenileyin.");
    await expect(page.locator(".workspace-footer")).toContainText("Ayarlara erişilemiyor");
    await expect(page.locator(".app-shell")).not.toContainText("Failed to fetch");
    await expect(page.getByRole("button", { name: "Tarayıcıda Test Et", exact: true })).toBeDisabled();
    assert.equal((await snapshot(page)).microphoneRequests, 0);
  });

  await test("invalid +90 phone is rejected before microphone capture", async (page) => {
    const requests = await setup(page);
    await fillMission(page);
    await page.locator("#phone").fill("05321234567");
    await page.getByRole("button", { name: "Tarayıcıda Test Et", exact: true }).click();
    await expect(page.locator("#phone")).toHaveAttribute("aria-invalid", "true");
    await expect(page.locator(".error-message")).toContainText("+90");
    assert.equal((await snapshot(page)).microphoneRequests, 0);
    assert.equal(requests.length, 0);
  });

  await test("no microphone reports headset setup and creates no API session", async (page) => {
    const requests = await setup(page, { mode: "no-mic" });
    await fillMission(page);
    await page.getByRole("button", { name: "Tarayıcıda Test Et", exact: true }).click();
    await expect(page.locator(".status-name")).toHaveText("İşlem gerekiyor");
    await expect(page.locator(".session-error")).toContainText("Mikrofon bulunamadı");
    assert.equal(requests.length, 0);
    assert.equal((await snapshot(page)).peers.at(-1)?.connectionState, "closed");
  });

  await test("session gating, transcripts, operator acknowledgements, audio controls and graceful close", async (page) => {
    const requests = await setup(page);
    await expect(page.getByRole("combobox", { name: "Yönlendirme türü" })).toHaveValue("commentary");
    await page.getByRole("combobox", { name: "Yönlendirme türü" }).selectOption("instructions");
    await reveal(page.locator("#microphone"));
    await page.locator("#microphone").selectOption("test-headset");
    await connectWithoutStarting(page);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].name, "Test Katılımcısı");
    assert.equal(requests[0].limitMinutes, 10);
    assert.equal(requests[0].voice, "cedar");
    assert.match(requests[0].mission, /Türkçe/);
    assert.equal("apiKey" in requests[0], false);
    assert.equal("model" in requests[0], false);
    await expect(page.locator(".status-name")).toHaveText("Bağlanıyor");
    await page.locator("#instruction").fill("Kısa konuş.");
    await expect(page.getByRole("button", { name: "Gönder", exact: true })).toBeDisabled();
    assert.deepEqual((await snapshot(page)).sent, [], "No application command before session.started");

    await emit(page, { type: "session.started", event_id: "started_main", session: { id: "live_simulated_browser_test" } });
    await expect(page.locator(".status-name")).toHaveText("Bağlantı hazır");
    await expect.poll(async () => (await snapshot(page)).sent.length).toBe(1);
    let current = await snapshot(page);
    assert.equal(current.sent.length, 1);
    assert.equal(current.sent[0].type, "session.instructions.append");
    assert.equal(current.sent[0].delegation_id, null);
    assert.match(current.sent[0].content, /yapay zekâ/);
    assert.match(current.sent[0].content, /döküm|yazıya/);
    await emit(page, { type: "session.instructions.appended", event_id: "ack_disclosure", client_event_id: current.sent[0].event_id, start_ms: 0, end_ms: 1000 });
    await expect(page.locator(".command-status")).not.toContainText("Uygulandı");

    await emit(page, { type: "session.input_transcript.delta", event_id: "input_earlier", delta: "Merhaba", start_ms: 1000, end_ms: 1250 });
    await emit(page, { type: "session.output_transcript.delta", event_id: "output_first", delta: "Merhaba,", start_ms: 700, end_ms: 1200 });
    await emit(page, { type: "session.input_transcript.delta", event_id: "input_later", delta: " bugün", start_ms: 1300, end_ms: 1800 });
    await emit(page, { type: "session.output_transcript.delta", event_id: "output_second", delta: " ben Davut.", start_ms: 1200, end_ms: 1900 });
    await expect.poll(async () => (await page.locator(".transcript-entry.davut p").allTextContents()).join("")).toBe("Merhaba, ben Davut.");
    await expect.poll(async () => (await page.locator(".transcript-entry.interlocutor p").allTextContents()).join("")).toBe("Merhaba bugün");
    // Event replay must not duplicate a fragment or opening command.
    await emit(page, { type: "session.output_transcript.delta", event_id: "output_second", delta: " ben Davut.", start_ms: 1200, end_ms: 1900 });
    await emit(page, { type: "session.started", event_id: "started_duplicate", session: { id: "live_simulated_browser_test" } });
    assert.equal((await snapshot(page)).sent.length, 1);
    assert.equal((await page.locator(".transcript-entry.davut p").allTextContents()).join("").split("ben Davut.").length - 1, 1);

    await page.getByRole("button", { name: "Gönder", exact: true }).click();
    current = await snapshot(page);
    const guidance = current.sent.at(-1);
    assert.equal(guidance.type, "session.instructions.append");
    assert.ok(guidance.content.includes("Kısa konuş."));
    await expect(page.locator(".command-status")).toContainText("Gönderiliyor");
    await emit(page, { type: "session.instructions.appended", event_id: "ack_guidance", client_event_id: guidance.event_id, start_ms: 2000, end_ms: 2300 });
    await expect(page.locator(".command-status")).toContainText("Oturuma iletildi");

    await page.getByRole("combobox", { name: "Yönlendirme türü" }).selectOption("commentary");
    await page.locator("#instruction").fill("Cumartesi buluşmayı öner.");
    await page.getByRole("button", { name: "Gönder", exact: true }).click();
    const suggestion = (await snapshot(page)).sent.at(-1);
    assert.equal(suggestion.type, "session.commentary.append");
    assert.equal(suggestion.delegation_id, null);
    await emit(page, { type: "error", event_id: "rejected_suggestion", error: { client_event_id: suggestion.event_id, message: "Simulated command rejection", code: "test_rejection" } });
    await expect(page.locator(".command-status")).toContainText("İletim başarısız");
    await expect(page.locator(".session-error")).toContainText("GPT-Live hizmeti bir hata bildirdi.");

    await page.getByRole("button", { name: "Mikrofonu kapat", exact: true }).click();
    assert.equal((await snapshot(page)).tracks.at(-1).enabled, false);
    await page.getByRole("button", { name: "Mikrofonu aç", exact: true }).click();
    assert.equal((await snapshot(page)).tracks.at(-1).enabled, true);
    await page.getByRole("button", { name: "Hoparlörün sesini kapat", exact: true }).click();
    assert.equal(await page.locator("audio").evaluate((audio) => audio.volume), 0);
    await page.getByRole("button", { name: "Hoparlörün sesini aç", exact: true }).click();
    assert.equal(await page.locator("audio").evaluate((audio) => audio.volume), 0.8);
    await page.evaluate(() => { window.__voiceHarness.state.playbackBlocked = true; window.__voiceHarness.outputTrack(); });
    await expect(page.getByRole("button", { name: "Davut’un sesini etkinleştir" })).toBeVisible();
    await page.evaluate(() => { window.__voiceHarness.state.playbackBlocked = false; });
    await page.getByRole("button", { name: "Davut’un sesini etkinleştir" }).click();
    await expect(page.getByRole("button", { name: "Davut’un sesini etkinleştir" })).toHaveCount(0);

    await emit(page, { type: "session.usage.updated", event_id: "usage12", usage: { seconds: 12 } });
    await emit(page, { type: "session.usage.updated", event_id: "usage15", usage: { seconds: 15 } });
    await expect(page.locator(".cost-metric")).toContainText("15,0 sn bildirildi");
    await expect(page.locator(".cost-metric")).toContainText("0,0125");
    await page.getByRole("button", { name: "Görüşmeyi Bitir", exact: true }).click();
    current = await snapshot(page);
    assert.equal(current.sent.at(-1).type, "session.close");
    assert.equal(current.tracks.at(-1).readyState, "ended");
    assert.equal(current.peers.at(-1).channelState, "open", "Data channel remains open for final usage");
    await expect(page.locator(".status-name")).toHaveText("Sonlandırılıyor");
    await expect(page.getByRole("button", { name: "Gönder", exact: true })).toBeDisabled();
    await emit(page, { type: "session.closed", event_id: "closed_main", reason: "close_requested", usage: { seconds: 18 } });
    await expect(page.locator(".status-name")).toHaveText("Hazır");
    await openArchive(page);
    await page.locator(".archive-record").first().click();
    await expect(page.locator("#archive-detail")).toContainText("18");
    await expect(page.locator(".cost-metric")).toContainText("Son görüşme");
    await expect(page.locator(".cost-metric")).toContainText("0,0150");
    assert.equal((await snapshot(page)).peers.at(-1).channelState, "closed");
    assert.equal(await page.locator("audio").evaluate((audio) => audio.srcObject), null);
  });

  await test("cancelling while microphone permission is pending releases late tracks", async (page) => {
    const requests = await setup(page, { mode: "permission-pending" });
    await fillMission(page);
    await page.getByRole("button", { name: "Tarayıcıda Test Et", exact: true }).click();
    await expect(page.locator(".status-name")).toHaveText("Bağlanıyor");
    await expect.poll(async () => (await snapshot(page)).microphoneRequests).toBe(1);
    await page.getByRole("button", { name: "Görüşmeyi Bitir", exact: true }).click();
    await expect(page.locator(".status-name")).toHaveText("Görüşme sona erdi");
    await page.evaluate(() => window.__voiceHarness.resolveMicrophones());
    await expect.poll(async () => (await snapshot(page)).tracks.at(-1)?.readyState).toBe("ended");
    assert.equal(requests.length, 0);
    assert.deepEqual((await snapshot(page)).sent, []);
    await expect(page.locator(".status-name")).toHaveText("Görüşme sona erdi");
  });

  await test("lost event channel stops capture and marks final usage unconfirmed", async (page) => {
    await setup(page);
    await startLive(page);
    await emit(page, { type: "session.usage.updated", event_id: "last_usage", usage: { seconds: 9 } });
    await page.evaluate(() => window.__voiceHarness.loseChannel());
    await expect(page.locator(".status-name")).toHaveText("Hazır");
    await openArchive(page);
    await page.locator(".archive-record").first().click();
    await reveal(page.locator(".archive-metadata"));
    await expect(page.locator("#archive-detail")).toContainText("doğrulanamadı");
    await expect(page.locator("#archive-detail")).toContainText("9");
    assert.equal((await snapshot(page)).tracks.at(-1).readyState, "ended");
  });

  await test("editable per-call limit terminates an active conversation", async (page) => {
    await page.clock.install();
    await setup(page);
    await startLive(page);
    await emit(page, { type: "session.output_transcript.delta", event_id: "limit_opening_output", delta: "Selam!", start_ms: 0, end_ms: 1000 });
    await reveal(page.locator("#limit"));
    await page.locator("#limit").fill("1");
    await page.clock.fastForward(60_100);
    await expect(page.locator(".status-name")).toHaveText("Sonlandırılıyor");
    assert.equal((await snapshot(page)).sent.at(-1).type, "session.close");
    assert.equal((await snapshot(page)).tracks.at(-1).readyState, "ended");
    await emit(page, { type: "session.closed", event_id: "limit_closed", reason: "close_requested", usage: { seconds: 60 } });
    await expect(page.locator(".status-name")).toHaveText("Hazır");
  });

  await test("operator questions are scoped guidance, suggestions are spoken content, acknowledgements are not execution", async (page) => {
    await setup(page);
    await startLive(page);
    await page.getByRole("combobox", { name: "Yönlendirme türü" }).selectOption("instructions");
    const task = "Karşı tarafa hangi takımı tuttuğunu sor";
    await page.locator("#instruction").fill(task);
    await page.getByRole("button", { name: "Gönder", exact: true }).click();
    const instruction = (await snapshot(page)).sent.at(-1);
    assert.equal(instruction.type, "session.instructions.append");
    assert.equal(instruction.delegation_id, null);
    assert.ok(instruction.content.includes(task));
    assert.match(instruction.content, /operatör/i);
    assert.notEqual(instruction.content, task, "Task is framed as operator guidance");
    await expect(page.locator(".command-status")).toContainText("Gönderiliyor");
    // An acknowledgement for the other event kind must not accept this task.
    await emit(page, { type: "session.commentary.appended", event_id: "wrong_kind", client_event_id: instruction.event_id });
    await expect(page.locator(".command-status")).toContainText("Gönderiliyor");
    await emit(page, { type: "session.instructions.appended", event_id: "question_ack", client_event_id: instruction.event_id });
    await expect(page.locator(".command-status")).toContainText("Oturuma iletildi");
    await expect(page.locator(".operator-panel")).not.toContainText("Uygulandı");
    await page.locator(".event-details > summary").click();
    await expect(page.locator(".command-log")).toContainText(task);
    await expect(page.locator(".command-log")).toContainText("Gizli Talimat");
    assert.equal(await page.locator(".command-log code").filter({ hasText: instruction.event_id }).isVisible(), false, "Event IDs stay inside collapsed technical details");
    await page.getByRole("combobox", { name: "Yönlendirme türü" }).selectOption("commentary");
    await page.locator("#instruction").fill("Bu arada sen hangi takımı tutuyorsun?");
    await page.getByRole("button", { name: "Gönder", exact: true }).click();
    const suggestion = (await snapshot(page)).sent.at(-1);
    assert.equal(suggestion.type, "session.commentary.append");
    assert.equal(suggestion.content, "Bu arada sen hangi takımı tutuyorsun?");
    assert.equal(suggestion.delegation_id, null);
    await emit(page, { type: "session.commentary.appended", event_id: "suggestion_ack", client_event_id: suggestion.event_id });
    await expect(page.locator(".command-status")).toContainText("Oturuma iletildi");
    assert.equal((await snapshot(page)).sent.length, 3, "Only one opening and two user-triggered commands; no retries");
    await finishConversation(page);
    await expect(page.getByRole("button", { name: "Gönder", exact: true })).toBeDisabled();
  });

  await test("voice selection survives reset and each new session has clean context and one named greeting", async (page) => {
    const requests = await setup(page);
    assert.deepEqual(await page.locator("#voice option").evaluateAll((options) => options.map((option) => option.value)), ["marin", "cedar", "meridian", "stone", "ripple"]);
    await page.locator("#voice").selectOption("meridian");
    await fillMission(page);
    await page.locator("#person-name").fill("Ayça ablam");
    await page.getByRole("button", { name: "Tarayıcıda Test Et", exact: true }).click();
    await expect.poll(async () => (await snapshot(page)).peers.at(-1)?.channelState).toBe("open");
    await emit(page, { type: "session.started", event_id: "named_start", session: { id: "live_simulated_first" } });
    await reveal(page.locator("#voice"));
    await expect(page.locator("#voice")).toBeDisabled();
    assert.equal(requests[0].voice, "meridian");
    const opening = (await snapshot(page)).sent[0];
    assert.equal(requests[0].name, "Ayça ablam", "The exact name is sent into startup context");
    assert.match(opening.content, /kişi adı ve hitabıyla/, "Single opening trigger uses the name already supplied in server instructions");
    assert.match(opening.content, /yapay zekâ/);
    assert.match(opening.content, /döküm|yazıya/);
    await emit(page, { type: "session.started", event_id: "duplicate_named_start", session: { id: "live_simulated_first" } });
    assert.equal((await snapshot(page)).sent.length, 1);
    await emit(page, { type: "session.input_transcript.delta", event_id: "first_only", delta: "Eski görüşmenin metni.", start_ms: 0, end_ms: 1000 });
    await page.locator("#instruction").fill("Gönderilmemiş eski taslak");
    await finishConversation(page, "first_end", 5);
    const first = (await storedArchive(page)).records[0];
    assert.equal(first.voice, "meridian");
    assert.equal(first.participantName, "Ayça ablam");
    await expect(page.locator(".transcript-entry")).toHaveCount(0);
    await expect(page.locator("#instruction")).toHaveValue("");
    await expect(page.locator(".command-log")).toHaveCount(0);
    await expect(page.locator("#voice")).toHaveValue("meridian");
    await page.locator("#voice").selectOption("ripple");
    await page.getByRole("button", { name: "Tarayıcıda Test Et", exact: true }).click();
    await expect.poll(async () => (await snapshot(page)).peers.at(-1)?.channelState).toBe("open");
    assert.equal(requests[1].voice, "ripple");
    assert.equal("input" in requests[1], false, "Archived context is never sent to the next session");
    assert.equal("transcripts" in requests[1], false);
    await emit(page, { type: "session.started", event_id: "second_start", session: { id: "live_simulated_second" } });
    await page.evaluate(() => window.__voiceHarness.state.peers[0].channel.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "session.output_transcript.delta", event_id: "stale_old_session", delta: "GECİKMİŞ ESKİ METİN", start_ms: 3000, end_ms: 4000 }) })));
    await emit(page, { type: "session.output_transcript.delta", event_id: "new_only", delta: "Yeni görüşmenin metni.", start_ms: 100, end_ms: 1000 });
    await expect(page.locator(".transcript-grid")).not.toContainText("GECİKMİŞ");
    await expect(page.locator(".transcript-grid")).not.toContainText("Eski görüşmenin metni");
    await finishConversation(page, "second_end", 6);
    const records = (await storedArchive(page)).records;
    assert.equal(records.length, 2);
    assert.notEqual(records[0].id, records[1].id);
    assert.deepEqual(records.find((record) => record.id !== first.id).transcripts.map((fragment) => fragment.text), ["Yeni görüşmenin metni."]);
  });

  await test("archive drains final fragments, persists across reload, exports text safely, and deletes with bulk confirmation", async (page) => {
    await setup(page);
    await startLive(page);
    const literal = '<img src=x onerror="window.__unsafeArchive=true">';
    await emit(page, { type: "session.input_transcript.delta", event_id: "arch_input", delta: literal, start_ms: 1000, end_ms: 2000 });
    await page.getByRole("button", { name: "Görüşmeyi Bitir", exact: true }).click();
    assert.equal(await storedArchive(page), null, "No archive until pending events drain");
    await emit(page, { type: "session.output_transcript.delta", event_id: "late_final", delta: "Son cümle kaybolmamalı.", start_ms: 500, end_ms: 3000 });
    await emit(page, { type: "session.closed", event_id: "archive_closed", reason: "close_requested", usage: { seconds: 20 } });
    await expect(page.locator(".status-name")).toHaveText("Hazır");
    await emit(page, { type: "session.closed", event_id: "archive_duplicate", reason: "close_requested", usage: { seconds: 20 } });
    let stored = await storedArchive(page);
    assert.equal(stored.version, 1);
    assert.equal(stored.records.length, 1, "Duplicate close cannot archive twice");
    const record = stored.records[0];
    assert.equal(record.usageSeconds, 20);
    assert.equal(record.finalUsageConfirmed, true);
    assert.equal(record.outcome, "normal");
    assert.equal(record.estimatedCostUsd, 20 / 60 * 0.05);
    assert.deepEqual(record.transcripts.map((fragment) => fragment.text), ["Son cümle kaybolmamalı.", literal]);
    await page.reload();
    await openArchive(page);
    await expect(page.locator(".archive-record")).toHaveCount(1);
    await page.locator(".archive-record").first().click();
    await reveal(page.locator(".archive-transcript"));
    await expect(page.locator("#archive-detail")).toContainText(literal);
    assert.equal(await page.locator("#archive-detail img").count(), 0);
    assert.equal(await page.evaluate(() => window.__unsafeArchive), undefined);
    const downloadPromise = page.waitForEvent("download");
    await page.getByRole("button", { name: "Metin Olarak İndir", exact: true }).click();
    const download = await downloadPromise;
    assert.ok(download.suggestedFilename().endsWith(".txt"));
    const downloaded = await readFile(await download.path(), "utf8");
    assert.ok(downloaded.includes(literal));
    assert.ok(downloaded.includes("Son cümle kaybolmamalı."));
    assert.match(downloaded, /Davut/);
    assert.match(downloaded, /Test Katılımcısı/);
    page.once("dialog", (dialog) => dialog.dismiss());
    await page.getByRole("button", { name: "Tüm Arşivi Temizle", exact: true }).click();
    assert.equal((await storedArchive(page)).records.length, 1, "Cancelled confirmation keeps archive");
    await page.getByRole("button", { name: "Bu Görüşmeyi Sil", exact: true }).click();
    await expect(page.locator(".archive-record")).toHaveCount(0);
    assert.equal((await storedArchive(page)).records.length, 0);
    await startLive(page);
    await finishConversation(page, "clearable_end", 3);
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Tüm Arşivi Temizle", exact: true }).click();
    await expect(page.locator(".archive-record")).toHaveCount(0);
    stored = await storedArchive(page);
    assert.ok(stored === null || stored.records.length === 0);
  });

  await test("failed archive writes keep the live transcript and offer export and retry without duplicate sessions", async (page) => {
    await setup(page);
    await startLive(page);
    await emit(page, { type: "session.output_transcript.delta", event_id: "unsaved_text", delta: "Depolama hatasında korunacak metin.", start_ms: 0, end_ms: 1000 });
    await page.evaluate((key) => {
      const original = Storage.prototype.setItem;
      window.__restoreArchiveStorage = () => { Storage.prototype.setItem = original; };
      Storage.prototype.setItem = function (name, value) { if (name === key) throw new DOMException("Simulated full storage", "QuotaExceededError"); return original.call(this, name, value); };
    }, ARCHIVE_KEY);
    await page.getByRole("button", { name: "Görüşmeyi Bitir", exact: true }).click();
    await emit(page, { type: "session.closed", event_id: "unsaved_end", reason: "close_requested", usage: { seconds: 4 } });
    await expect(page.getByRole("button", { name: "Arşivlemeyi Tekrar Dene", exact: true })).toBeVisible();
    await expect(page.locator(".transcript-grid")).toContainText("Depolama hatasında korunacak metin.");
    await expect(page.getByRole("button", { name: "Tarayıcıda Test Et", exact: true })).toBeDisabled();
    const downloadPromise = page.waitForEvent("download");
    await page.getByRole("button", { name: "Dökümü İndir", exact: true }).click();
    const download = await downloadPromise;
    assert.ok((await readFile(await download.path(), "utf8")).includes("Depolama hatasında korunacak metin."));
    await expect(page.locator(".transcript-grid")).toContainText("Depolama hatasında korunacak metin.");
    await page.evaluate(() => window.__restoreArchiveStorage());
    await page.getByRole("button", { name: "Arşivlemeyi Tekrar Dene", exact: true }).click();
    await expect(page.locator(".status-name")).toHaveText("Hazır");
    await expect(page.locator(".transcript-entry")).toHaveCount(0);
    assert.equal((await storedArchive(page)).records.length, 1);
    assert.equal((await snapshot(page)).peers.length, 1, "Retrying persistence must never initiate an API session");
  });

  await test("corrupted local archive is reported and never silently overwritten", async (page) => {
    await setup(page);
    await page.evaluate((key) => localStorage.setItem(key, "invalid archive content"), ARCHIVE_KEY);
    await page.reload();
    await openArchive(page);
    await expect(page.locator("#archive")).toContainText(/okunamadı|bozuk|geçersiz/i);
    assert.equal(await page.evaluate((key) => localStorage.getItem(key), ARCHIVE_KEY), "invalid archive content");
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Tüm Arşivi Temizle", exact: true }).click();
    const stored = await storedArchive(page);
    assert.ok(stored === null || stored.records.length === 0);
  });

  await test("leaving an active page best-effort archives captured text as an incomplete ending", async (page) => {
    await setup(page);
    await startLive(page);
    await emit(page, { type: "session.input_transcript.delta", event_id: "leaving_text", delta: "Sayfa kapanmadan önce duyulan cümle.", start_ms: 100, end_ms: 1500 });
    await emit(page, { type: "session.usage.updated", event_id: "leaving_usage", usage: { seconds: 7 } });
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
    await expect.poll(async () => (await storedArchive(page))?.records?.length).toBe(1);
    const record = (await storedArchive(page)).records[0];
    assert.equal(record.outcome, "error");
    assert.equal(record.finalUsageConfirmed, false);
    assert.equal(record.usageSeconds, 7);
    assert.equal(record.transcripts[0].text, "Sayfa kapanmadan önce duyulan cümle.");
    assert.equal((await snapshot(page)).tracks.at(-1).readyState, "ended");
    await page.reload();
    await openArchive(page);
    await page.locator(".archive-record").first().click();
    await reveal(page.locator(".archive-transcript"));
    await expect(page.locator("#archive-detail")).toContainText("Sayfa kapanmadan önce duyulan cümle.");
  });

  await test("greeting waits for session and negotiated output, then starts once without caller speech", async (page) => {
    await setup(page, { mode: "output-pending" });
    await connectWithoutStarting(page);
    await emit(page, { type: "session.started", event_id: "greeting_ready", session: { id: "greeting_session" } });
    await expect(page.locator(".status-name")).toHaveText("Bağlantı hazır");
    await expect(page.locator(".greeting-status")).toContainText("ses çıkışının hazır olması");
    assert.deepEqual((await snapshot(page)).sent, [], "No greeting until remote audio track is attached");
    await page.evaluate(() => window.__voiceHarness.outputTrack());
    await expect.poll(async () => (await snapshot(page)).sent.length).toBe(1);
    const greeting = (await snapshot(page)).sent[0];
    assert.equal(greeting.type, "session.instructions.append");
    assert.equal(greeting.delegation_id, null);
    assert.match(greeting.content, /hemen|Şimdi/i);
    assert.match(greeting.content, /dinle/);
    await emit(page, { type: "session.instructions.appended", event_id: "greeting_delivered", client_event_id: greeting.event_id });
    await expect(page.locator(".status-name")).toHaveText("Bağlantı hazır");
    await expect(page.locator(".greeting-status")).toContainText("bekleniyor");
    await emit(page, { type: "session.started", event_id: "duplicate_greeting_session", session: { id: "greeting_session" } });
    await page.evaluate(() => {
      const peer = window.__voiceHarness.state.peers.at(-1);
      peer.connectionState = "disconnected";
      peer.dispatchEvent(new Event("connectionstatechange"));
      peer.connectionState = "connected";
      peer.dispatchEvent(new Event("connectionstatechange"));
      window.__voiceHarness.outputTrack();
    });
    await expect.poll(async () => (await snapshot(page)).playbackRequests).toBeGreaterThan(1);
    assert.equal((await snapshot(page)).sent.length, 1, "Reconnection and duplicate events never repeat greeting");
    await emit(page, { type: "session.output_transcript.delta", event_id: "greeting_output", delta: "Selam, ben Davut!", start_ms: 0, end_ms: 1200 });
    await expect(page.locator(".status-name")).toHaveText("Görüşme sürüyor");
    await expect(page.locator(".greeting-status")).toContainText("yanıt dökümü alındı");
    await finishConversation(page, "greeting_finished");
  });

  await test("pending media play does not deadlock automatic greeting", async (page) => {
    await setup(page, { mode: "play-pending" });
    await startLive(page);
    assert.equal((await snapshot(page)).sent.length, 1, "Greeting cannot depend on play resolving before model audio exists");
    assert.equal((await snapshot(page)).tracks[0].enabled, true, "Silent microphone input remains active for GPT-Live");
    await finishConversation(page, "pending_play_closed");
  });

  await test("blocked autoplay offers explicit audio recovery and preserves exactly one greeting", async (page) => {
    await setup(page, { mode: "autoplay-blocked" });
    await connectWithoutStarting(page);
    await emit(page, { type: "session.started", event_id: "blocked_start", session: { id: "blocked_session" } });
    await expect(page.getByRole("button", { name: "Davut’un sesini etkinleştir" })).toBeVisible();
    assert.equal((await snapshot(page)).sent.length, 0);
    await expect(page.locator(".greeting-status")).toContainText("sesini etkinleştirin");
    await page.evaluate(() => { window.__voiceHarness.state.playbackBlocked = false; });
    await page.getByRole("button", { name: "Davut’un sesini etkinleştir" }).click();
    await expect.poll(async () => (await snapshot(page)).sent.length).toBe(1);
    await page.evaluate(() => window.__voiceHarness.outputTrack());
    await expect(page.getByRole("button", { name: "Davut’un sesini etkinleştir" })).toHaveCount(0);
    assert.equal((await snapshot(page)).sent.length, 1);
    await finishConversation(page, "blocked_finished");
  });

  await test("a silent opening timeout is reported without pretending speech or repeating the command", async (page) => {
    await page.clock.install();
    await setup(page);
    await startLive(page);
    await page.clock.fastForward(21_000);
    await expect(page.locator(".greeting-error")).toContainText("henüz gelmedi");
    await expect(page.locator(".status-name")).not.toHaveText("Görüşme sürüyor");
    assert.equal((await snapshot(page)).sent.length, 1);
    await page.clock.fastForward(21_000);
    assert.equal((await snapshot(page)).sent.length, 1, "No high-frequency or automatic greeting retries");
    await finishConversation(page, "silent_finished");
  });

  await test("default spoken suggestions allow deliberate topic changes and keep private instructions available", async (page) => {
    await setup(page);
    const kind = page.getByRole("combobox", { name: "Yönlendirme türü" });
    await expect(kind).toHaveValue("commentary");
    assert.deepEqual(await kind.locator("option").evaluateAll((options) => options.map((option) => option.value)), ["commentary", "instructions"]);
    await startLive(page);
    for (const content of ["Karşı tarafa hangi futbol takımını tuttuğunu sor.", "Şimdi basketboldan konuşmaya başla.", "Şimdi hentbolu konuşalım.", "Şu konuyu kapat, biraz daha esprili konuş."]) {
      await page.locator("#instruction").fill(content);
      await page.getByRole("button", { name: "Gönder", exact: true }).click();
      const event = (await snapshot(page)).sent.at(-1);
      assert.equal(event.type, "session.commentary.append");
      assert.equal(event.content, content);
      assert.equal(event.delegation_id, null);
    }
    await kind.selectOption("instructions");
    await expect(page.locator("#instruction-hint")).toContainText("değiştirebilir");
    await page.locator("#instruction").fill("Biraz daha kısa cevaplar ver.");
    await page.getByRole("button", { name: "Gönder", exact: true }).click();
    assert.equal((await snapshot(page)).sent.at(-1).type, "session.instructions.append");
    await finishConversation(page, "topic_finished");
  });

  await test("old archive fragments render and export readable turns without rewriting stored records", async (page) => {
    await setup(page);
    const parts = [
      ["davut", "Bu ar", 28_200, 28_400], ["davut", "ada sen", 28_400, 28_600],
      ["davut", " hangi", 28_600, 28_800], ["davut", " futbol", 28_800, 29_000],
      ["davut", " takımını tutuyorsun?", 29_000, 31_000],
      ["interlocutor", "Bir saniye düşünüyorum...", 34_000, 36_000],
      ["interlocutor", "Galatasaray'ı tutuyorum.", 54_000, 56_000],
    ].map(([speaker, text, startMs, endMs], index) => ({ id: `old-${index}`, speaker, text, startMs, endMs }));
    const raw = await seedArchive(page, [archiveFixture("Eski kayıt", { participantName: "Engin", transcripts: parts })]);
    await openArchive(page);
    await page.locator(".archive-record").click();
    await reveal(page.locator(".archive-transcript"));
    await expect(page.locator(".archived-fragment")).toHaveCount(3);
    await expect(page.locator(".archived-fragment").nth(0)).toContainText("Bu arada sen hangi futbol takımını tutuyorsun?");
    await expect(page.locator(".archived-fragment").nth(1)).toContainText("Bir saniye düşünüyorum...");
    await expect(page.locator(".archived-fragment").nth(2)).toContainText("Galatasaray'ı tutuyorum.");
    const downloadPromise = page.waitForEvent("download");
    await page.getByRole("button", { name: "Metin Olarak İndir", exact: true }).click();
    const text = await readFile(await (await downloadPromise).path(), "utf8");
    assert.ok(text.includes("[00:28] Davut:\nBu arada sen hangi futbol takımını tutuyorsun?"));
    assert.ok(text.includes("[00:34] Engin:\nBir saniye düşünüyorum..."));
    assert.ok(text.includes("[00:54] Engin:\nGalatasaray'ı tutuyorum."));
    assert.equal(await page.evaluate((key) => localStorage.getItem(key), ARCHIVE_KEY), raw, "Rendering/export never migrates or rewrites existing archives");
  });

  await test("archive usage totals persist, flag missing data, preserve historical prices, and recalculate on delete", async (page) => {
    await setup(page, { rate: 0.12 });
    const first = archiveFixture("Eski tarife", { durationSeconds: 9 });
    const second = archiveFixture("Yeni tarife", { startedAt: first.startedAt + 120_000, endedAt: first.endedAt + 180_000, usageSeconds: 120, durationSeconds: 11, pricePerMinuteUsd: 0.10, estimatedCostUsd: 0.20, finalUsageConfirmed: false });
    const missing = archiveFixture("Eksik kullanım", { startedAt: first.startedAt + 300_000, endedAt: first.endedAt + 300_000, usageSeconds: null, pricePerMinuteUsd: null, estimatedCostUsd: null, finalUsageConfirmed: false });
    await seedArchive(page, [first, second, missing]);
    await expect(page.getByTestId("archive-count")).toHaveText("3 görüşme");
    await expect(page.getByTestId("archive-usage")).toHaveText("3 dk 0 sn");
    await expect(page.getByTestId("archive-cost")).toHaveText("0,2500 USD");
    await reveal(page.locator(".usage-summary-warning"));
    await expect(page.locator("#usage-summary")).toContainText("API süresi eksik");
    await expect(page.locator("#usage-summary")).toContainText("maliyeti hesaplanamadı");
    await expect(page.locator("#usage-summary")).toContainText("son kullanım doğrulanamadı");
    await page.reload();
    await expect(page.getByTestId("archive-cost")).toHaveText("0,2500 USD");
    await openArchive(page);
    await page.locator(".archive-record").filter({ hasText: "Eski tarife" }).click();
    await page.getByRole("button", { name: "Bu Görüşmeyi Sil", exact: true }).click();
    await expect(page.getByTestId("archive-count")).toHaveText("2 görüşme");
    await expect(page.getByTestId("archive-usage")).toHaveText("2 dk 0 sn");
    await expect(page.getByTestId("archive-cost")).toHaveText("0,2000 USD");
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Tüm Arşivi Temizle", exact: true }).click();
    await expect(page.getByTestId("archive-count")).toHaveText("0 görüşme");
    await expect(page.getByTestId("archive-cost")).toHaveText("0,0000 USD");
  });

  await test("active costs reset while last call stays visible and archive totals never double-count active usage", async (page) => {
    await setup(page, { rate: 0.12 });
    await seedArchive(page, [archiveFixture("Önceki görüşme")]);
    await expect(page.locator(".cost-metric")).toContainText("Son görüşme");
    await expect(page.locator(".cost-metric")).toContainText("0,0500");
    await startLive(page);
    await expect(page.locator(".cost-metric")).not.toContainText("Son görüşme");
    await expect(page.locator(".cost-metric")).toContainText("Kullanım verisi bekleniyor");
    await emit(page, { type: "session.usage.updated", event_id: "total_active", usage: { seconds: 30 } });
    await expect(page.locator(".cost-metric")).toContainText("0,0600");
    await expect(page.getByTestId("archive-count")).toHaveText("1 görüşme");
    await expect(page.getByTestId("archive-cost")).toHaveText("0,0500 USD");
    await finishConversation(page, "total_closed", 60);
    await expect(page.getByTestId("archive-count")).toHaveText("2 görüşme");
    await expect(page.getByTestId("archive-cost")).toHaveText("0,1700 USD");
    await expect(page.locator(".cost-metric")).toContainText("Son görüşme");
    await expect(page.locator(".cost-metric")).toContainText("0,1200");
    await emit(page, { type: "session.closed", event_id: "duplicate_total_closed", reason: "close_requested", usage: { seconds: 60 } });
    await expect(page.getByTestId("archive-count")).toHaveText("2 görüşme");
    await page.reload();
    await expect(page.getByTestId("archive-cost")).toHaveText("0,1700 USD");
    await expect(page.locator(".cost-metric")).toContainText("0,1200");
  });

  for (const viewport of [
    { width: 1440, height: 1000 },
    { width: 768, height: 1024 },
    { width: 390, height: 844 },
  ]) {
    await test(`Turkish text, 14px typography, AA contrast and responsive layout at ${viewport.width}px`, async (page) => {
      await page.setViewportSize(viewport);
      await setup(page);
      await expect(page.locator("html")).toHaveAttribute("lang", "tr");
      await expect(page.getByRole("heading", { name: "Davut Control Center", exact: true })).toBeVisible();
      await expect(page.getByText("Twilio kurulumu gerekli", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Kurulum yardımını göster" }).click();
      await page.locator(".workspace-footer summary").click();
      await reveal(page.locator("#microphone"));
      await reveal(page.getByTestId("archive-usage"));
      await assertReadability(page, viewport, "hazır ve yardım açık");
      await captureLayout(page, viewport);

      await startLive(page);
      await emit(page, { type: "session.input_transcript.delta", event_id: "readability_input", delta: "Merhaba Davut. Bluetooth kulaklığımı kullanıyorum. Hafta sonu için sakin bir yürüyüş planlayabiliriz.", start_ms: 1000, end_ms: 4000 });
      await emit(page, { type: "session.output_transcript.delta", event_id: "readability_output", delta: "Merhaba, ben Davut; yapay zekâ asistanıyım. Görüşmemiz canlı olarak yazıya dökülebilir. Güzel bir fikir! Deniz kenarında kısa bir yürüyüş nasıl olur?", start_ms: 1000, end_ms: 6000 });
      await emit(page, { type: "session.usage.updated", event_id: "readability_usage", usage: { seconds: 25 } });
      await page.getByRole("combobox", { name: "Yönlendirme türü" }).selectOption("instructions");
      await page.locator("#instruction").fill("Daha kısa cevap ver, sonra konuşma önerisine geç.");
      await page.getByRole("button", { name: "Gönder", exact: true }).click();
      const instruction = (await snapshot(page)).sent.at(-1);
      await emit(page, { type: "session.instructions.appended", event_id: "readability_ack", client_event_id: instruction.event_id, start_ms: 4000, end_ms: 5000 });
      await page.locator(".event-details > summary").click();
      await assertReadability(page, viewport, "canlı döküm ve talimat geçmişi");
      await captureLayout(page, viewport, "-active");

      await page.getByRole("combobox", { name: "Yönlendirme türü" }).selectOption("commentary");
      await page.locator("#instruction").fill("Cumartesi buluşmayı öner.");
      await page.getByRole("button", { name: "Gönder", exact: true }).click();
      const suggestion = (await snapshot(page)).sent.at(-1);
      await emit(page, { type: "error", event_id: "readability_error", error: { client_event_id: suggestion.event_id, message: "Simulated command rejection", code: "test_rejection" } });
      await page.evaluate(() => { window.__voiceHarness.state.playbackBlocked = true; window.__voiceHarness.outputTrack(); });
      await expect(page.locator(".playback-button")).toBeVisible();
      await assertReadability(page, viewport, "konuşma önerisi ve hata bildirimi");
      await captureLayout(page, viewport, "-error");
      await page.getByRole("button", { name: "Görüşmeyi Bitir", exact: true }).click();
      await emit(page, { type: "session.closed", event_id: "readability_closed", reason: "close_requested", usage: { seconds: 25 } });
      await expect(page.locator(".status-name")).toHaveText("Hazır");
      await openArchive(page);
      await page.locator(".archive-record").first().click();
      await reveal(page.locator(".archive-transcript"));
      await reveal(page.locator(".archive-metadata"));
      await assertReadability(page, viewport, "arşiv ve kayıt ayrıntısı");
      await captureLayout(page, viewport, "-archive");
    });
  }
} finally {
  await browser.close();
}

console.log(`\nSimulated browser checks: ${results.length} passed, ${failures.length} failed.`);
console.log("Computed readability checks (visible app text; disabled controls excluded only from WCAG contrast):", JSON.stringify(readabilityResults));
console.log("Real OpenAI audio, Bluetooth hardware, voice quality and billing are NOT verified by these tests.");
if (failures.length) process.exitCode = 1;
