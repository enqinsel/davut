import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { request as httpRequest } from "node:http";
import { chmod, rm } from "node:fs/promises";
import twilio from "twilio";
import { PhoneManager } from "./manager";
import { PhoneRecordingService } from "./recording-service";
import { createMemoryRecordingStore } from "./recording-store";
import { readPhoneConfig } from "./config";
import { createPhoneServers, preparePhoneSocket } from "./http-server";
import { phoneSocketDirectory } from "./socket-path";
import { validatePhoneAction } from "./validation";
import { buildSessionConfig } from "../server/live-session";
import type { CreateCallOptions, PhoneSocket } from "./provider";
import type { PhoneStartRequest } from "./types";
import type { RecordingProvider } from "./recording-provider";

const id = "10000000-0000-4000-8000-000000000001";
const requestId = "10000000-0000-4000-8000-000000000002";
const accountSid = `AC${"a".repeat(32)}`;
const callSid = `CA${"b".repeat(32)}`;
const recordingSid = `RE${"c".repeat(32)}`;
const streamSid = `MZ${"f".repeat(32)}`;
const config = readPhoneConfig({ OPENAI_API_KEY: "test-only", TWILIO_ACCOUNT_SID: accountSid, TWILIO_AUTH_TOKEN: "d".repeat(32), TWILIO_PHONE_NUMBER: "+15005550006", TWILIO_ALLOWED_NUMBERS: "+905000000001", PUBLIC_MEDIA_BASE_URL: "https://unit.ngrok.app" });
const request: PhoneStartRequest = { requestId, confirmed: true, name: "Test", phone: "+905000000001", mission: "Kısa, muzip bir selamlama yap.", voice: "cedar", limitMinutes: 2 };
class FakeSocket extends EventEmitter implements PhoneSocket {
  readyState = 1; bufferedAmount = 0; sent: Record<string, unknown>[] = [];
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; this.emit("close"); }
  terminate() { this.close(); }
  receive(event: unknown) { this.emit("message", Buffer.from(JSON.stringify(event))); }
}
function harness() {
  let providerRequests = 0;
  const synthetic = { accountSid, callSid, sid: recordingSid, status: "completed", channels: 2, duration: "74" };
  const provider: RecordingProvider = {
    fetch: async () => { providerRequests++; return synthetic; },
    list: async () => { providerRequests++; return [synthetic]; },
    stop: async () => { providerRequests++; return { ...synthetic, status: "stopped" }; },
    remove: async () => { providerRequests++; return true; },
    media: async () => { providerRequests++; return { bytes: new Uint8Array([73, 68, 51, 4, 0]), contentType: "audio/mpeg" }; },
  };
  const store = createMemoryRecordingStore();
  const captures: { kind: string; audio?: string; timestamp?: number | null }[] = [];
  const recordings = Object.assign(new PhoneRecordingService(config, { provider, store }), {
    start: () => { captures.push({ kind: "start" }); },
    input: (_id: string, audio: string, timestamp: number | null) => { captures.push({ kind: "input", audio, timestamp }); },
    output: (_id: string, audio: string) => { captures.push({ kind: "output", audio }); },
  });
  const creates: CreateCallOptions[] = [];
  const live = new FakeSocket();
  const manager = new PhoneManager(config, {
    recordings, id: () => id, openLive: () => live,
    provider: { create: async (options) => { creates.push(options); return { sid: callSid, status: "queued" }; }, end: async (sid, status) => ({ sid, status, duration: "74" }) },
    timers: { closeTimeoutMs: 5 },
  });
  const connect = () => {
    const media = new FakeSocket();
    manager.attachMedia(id, media);
    media.receive({ event: "start", streamSid, start: { accountSid, callSid, streamSid, tracks: ["inbound"], mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } } });
    live.emit("open");
    live.receive({ type: "session.started", session: { id: "test-live" } });
    return media;
  };
  return { manager, recordings, captures, creates, live, connect, provider, store, providerRequests: () => providerRequests };
}

test("recording remains off by default and is rejected without strict consent before call creation", async () => {
  for (const consent of [undefined, false, "true"]) {
    const h = harness();
    const payload = { action: "start", ...request, recordAudio: true, recordingConsent: consent, participantInformed: true };
    assert.throws(() => validatePhoneAction(payload));
    await assert.rejects(h.manager.start(payload as PhoneStartRequest));
    assert.equal(h.creates.length, 0); assert.equal(h.recordings.list().length, 0);
  }
  for (const informed of [undefined, false, "true"]) {
    const h = harness();
    const payload = { action: "start", ...request, recordAudio: true, recordingConsent: true, participantInformed: informed };
    assert.throws(() => validatePhoneAction(payload));
    await assert.rejects(h.manager.start(payload as PhoneStartRequest));
    assert.equal(h.creates.length, 0); assert.equal(h.recordings.list().length, 0);
  }
  const h = harness();
  await h.manager.start(request);
  assert.equal(h.creates.length, 1);
  for (const key of ["record", "recordingChannels", "recordingTrack", "recordingStatusCallback"]) assert.equal(Object.hasOwn(h.creates[0], key), false);
  assert.equal(h.recordings.list().length, 0); assert.equal(h.providerRequests(), 0);
  await h.manager.shutdown();
});

test("asynchronous local recorder preparation cannot allow two concurrent paid call creates", async () => {
  const h = harness();
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  const reserve = h.recordings.reserve.bind(h.recordings);
  Object.defineProperty(h.recordings, "reserve", { value: async (id: string) => { await ready; return reserve(id); } });
  const payload = { ...request, recordAudio: true, recordingConsent: true, participantInformed: true };
  const first = h.manager.start(payload);
  await assert.rejects(h.manager.start({ ...payload, requestId: "10000000-0000-4000-8000-000000000003" }));
  assert.equal(h.creates.length, 0);
  release(); await first;
  assert.equal(h.creates.length, 1);
  await h.manager.shutdown();
});

test("consented capture preserves the live bridge and never creates a Twilio recording", async () => {
  const h = harness();
  const payload = { ...request, recordAudio: true, recordingConsent: true, participantInformed: true };
  await h.manager.start(payload); await h.manager.start(payload);
  assert.equal(h.creates.length, 1);
  const options = h.creates[0];
  for (const key of ["record", "recordingChannels", "recordingTrack", "recordingStatusCallback", "recordingStatusCallbackEvent", "trim"]) assert.equal(Object.hasOwn(options, key), false);
  assert.equal(options.timeLimit, 120);
  assert.equal(h.recordings.get(id)?.callSid, callSid);
  const media = h.connect();
  h.live.receive({ type: "session.started", session: { id: "test-live" } });
  const opening = h.live.sent.filter((event) => event.type === "session.instructions.append");
  assert.equal(opening.length, 1);
  assert.doesNotMatch(JSON.stringify(opening), /yapay zekâ olduğunu|ses kaydı/);
  assert.match(JSON.stringify(h.live.sent.find((item) => item.type === "session.start")), /önceden bilgilendirilip açıkça izin verdi/);
  media.receive({ event: "media", streamSid, media: { track: "inbound", payload: "////", timestamp: "120" } });
  h.live.receive({ type: "session.output_audio.delta", delta: "////" });
  assert.equal(h.live.sent.some((event) => event.type === "session.input_audio.append" && event.audio === "////"), true);
  assert.equal(media.sent.some((event) => event.event === "media"), true);
  assert.equal(h.providerRequests(), 0, "No Twilio Recordings API requests for new calls");
  assert.deepEqual(h.captures, [{ kind: "start" }, { kind: "input", audio: "////", timestamp: 120 }, { kind: "output", audio: "////" }]);
  media.send = () => { throw new Error("synthetic failed forwarding"); };
  h.live.receive({ type: "session.output_audio.delta", delta: "AAAA" });
  assert.equal(h.captures.filter((item) => item.kind === "output").length, 1, "failed forwarding never enters the Davut recording channel");
  await h.manager.stop(id);
  assert.equal(h.recordings.get(id)?.status, "processing");
  h.live.receive({ type: "session.closed", reason: "close_requested", usage: { seconds: 74 } });
  await h.manager.shutdown();
});

test("prior informed consent selects natural opening; browser and uninformed disclosure stay explicit", () => {
  const recorded = buildSessionConfig(request, "phone", { recordAudio: true, participantInformed: true });
  assert.match(recorded.instructions, /önceden bilgilendirilip açıkça izin verdi/);
  assert.match(recorded.instructions, /operatörün Mac bilgisayarında/);
  assert.match(recorded.instructions, /Operatörün adını veya onunla ilişkini başlangıç görevi özellikle istemedikçe söyleme/);
  assert.match(recorded.instructions, /Ses Kaydını Durdur/);
  assert.equal(recorded.instructions.includes("Ses dosyası kaydedilmiyor"), false);
  assert.equal(recorded.model, "gpt-live-1"); assert.equal(recorded.audio.output.voice, "cedar");
  assert.deepEqual(buildSessionConfig(request, "browser", { recordAudio: true }), buildSessionConfig(request, "browser"));
  assert.match(buildSessionConfig(request, "phone").instructions, /Devam etmenin uygun olup olmadığını sor, cevabı bekle/);
  assert.match(buildSessionConfig(request, "phone").instructions, /ses dosyası kaydedilmiyor/);
});

test("recording metadata write failure cannot prevent confirmed phone hangup and Live cleanup", async () => {
  const h = harness();
  await h.manager.start({ ...request, recordAudio: true, recordingConsent: true, participantInformed: true });
  const media = h.connect();
  h.store.write = () => { throw new Error("synthetic private disk error"); };
  await h.manager.stop(id);
  assert.equal(h.live.sent.some((event) => event.type === "session.close"), true);
  h.live.receive({ type: "session.closed", reason: "close_requested", usage: { seconds: 74 } });
  assert.equal(media.readyState, 3);
  assert.equal(h.manager.getSnapshot()?.status, "error");
  assert.match(h.manager.getSnapshot()?.error ?? "", /yerel durumu güncellenemedi/);
  assert.equal(JSON.stringify(h.manager.getSnapshot()).includes("synthetic private disk error"), false);
  await h.manager.shutdown();
});

test("recording callbacks authenticate exact call after restart; private controls and media stay off public listener", async () => {
  const h = harness();
  await h.manager.start({ ...request, recordAudio: true, recordingConsent: true, participantInformed: true });
  await h.manager.shutdown();
  const recordings = new PhoneRecordingService(config, { store: h.store, provider: h.provider });
  const servers = createPhoneServers(config, h.manager, { recordings });
  const project = `recording-integration-${process.pid}-${Date.now()}`;
  const socketPath = await preparePhoneSocket(project);
  servers.control.listen(socketPath); await once(servers.control, "listening"); await chmod(socketPath, 0o600);
  servers.media.listen(0, "127.0.0.1"); await once(servers.media, "listening");
  const address = servers.media.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const control = (path: string, action?: unknown) => new Promise<{ status: number; data: Buffer }>((resolve, reject) => {
    const req = httpRequest({ socketPath, path, method: action ? "POST" : "GET", headers: { "content-type": "application/json" } }, (res) => {
      const chunks: Buffer[] = []; res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode!, data: Buffer.concat(chunks) }));
    });
    req.on("error", reject); req.end(action ? JSON.stringify(action) : undefined);
  });
  try {
    for (const path of ["/recordings", `/recordings/media?sessionId=${id}`]) assert.equal((await fetch(base + path)).status, 404);
    const path = `/twilio/recording/${id}`;
    const params = { AccountSid: accountSid, CallSid: callSid, RecordingSid: recordingSid, RecordingStatus: "completed", RecordingChannels: "2", RecordingDuration: "74" };
    const options = { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params) };
    assert.equal((await fetch(base + path, options)).status, 403);
    const sign = (p: Record<string, string>) => twilio.getExpectedTwilioSignature(config.authToken, config.publicBaseUrl + path, p);
    const mismatched = { ...params, CallSid: `CA${"e".repeat(32)}` };
    assert.equal((await fetch(base + path, { ...options, body: new URLSearchParams(mismatched), headers: { ...options.headers, "X-Twilio-Signature": sign(mismatched) } })).status, 403);
    const priorMissing = config.missing;
    config.missing = ["TWILIO_ALLOWED_NUMBERS"];
    try { assert.equal((await fetch(base + path, { ...options, headers: { ...options.headers, "X-Twilio-Signature": sign(params) } })).status, 204); }
    finally { config.missing = priorMissing; }
    assert.equal(recordings.get(id)?.status, "completed");
    assert.equal(JSON.parse((await control("/recordings")).data.toString()).recordings[0].recordingSid, recordingSid);
    assert.equal((await control(`/recordings/media?sessionId=${id}`)).status, 200);
    assert.equal((await control("/recordings", { action: "delete", sessionId: id })).status, 400);
    const removed = await control("/recordings", { action: "delete", sessionId: id, confirmed: true });
    assert.equal(removed.status, 200); assert.equal(JSON.parse(removed.data.toString()).recording.status, "deleted");
    assert.equal((await control(`/recordings/media?sessionId=${id}`)).status, 409);
  } finally {
    servers.websocket.close(); servers.media.closeAllConnections(); servers.control.closeAllConnections();
    await Promise.all([new Promise<void>((resolve) => servers.control.close(() => resolve())), new Promise<void>((resolve) => servers.media.close(() => resolve()))]);
    await rm(phoneSocketDirectory(project), { recursive: true, force: true });
  }
});
