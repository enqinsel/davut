import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { PhoneManager, PhoneManagerError } from "./manager";
import { readPhoneConfig } from "./config";
import type { CallResult, CreateCallOptions, PhoneProvider, PhoneSocket } from "./provider";
import type { PhoneStartRequest } from "./types";
import { validatePhoneAction } from "./validation";
import { closedReasonMessage } from "../live/protocol";

const accountSid = `AC${"a".repeat(32)}`;
const callSid = `CA${"b".repeat(32)}`;
const streamSid = `MZ${"c".repeat(32)}`;
const config = readPhoneConfig({
  TWILIO_ACCOUNT_SID: accountSid, TWILIO_AUTH_TOKEN: "d".repeat(32),
  TWILIO_PHONE_NUMBER: "+12025550123", OPENAI_API_KEY: "test-only-openai-key",
  PUBLIC_MEDIA_BASE_URL: "https://davut-example.ngrok.app", TWILIO_ALLOWED_NUMBERS: "+905321234567",
  TWILIO_VOICE_PRICE_PER_MINUTE_USD: "0.2", TWILIO_MEDIA_PRICE_PER_MINUTE_USD: "0.004",
});
const request: PhoneStartRequest = {
  requestId: "request-0001", confirmed: true, name: "Deniz", phone: "+905321234567",
  mission: "Hafta sonu planları hakkında sohbet et.", voice: "cedar", limitMinutes: 2,
};
class FakeSocket extends EventEmitter implements PhoneSocket {
  readyState = 1;
  bufferedAmount = 0;
  sent: Record<string, unknown>[] = [];
  send(data: string): void { this.sent.push(JSON.parse(data)); }
  close(): void { this.readyState = 3; this.emit("close"); }
  terminate(): void { this.close(); }
  receive(event: unknown): void { this.emit("message", Buffer.from(JSON.stringify(event))); }
}
function harness(options: {
  create?: PhoneProvider["create"];
  end?: PhoneProvider["end"];
  answerLimitMs?: number;
  closeTimeoutMs?: number;
  greetingTimeoutMs?: number;
  retentionMs?: number;
  startupTimeoutMs?: number;
  diagnostics?: boolean;
  monotonicNow?: () => number;
} = {}) {
  let counter = 0;
  const creates: CreateCallOptions[] = [];
  const ends: { sid: string; status: string }[] = [];
  const liveSockets: FakeSocket[] = [];
  const manager = new PhoneManager(config, {
    diagnostics: options.diagnostics, monotonicNow: options.monotonicNow,
    provider: {
      create: async (settings) => { creates.push(settings); return options.create ? options.create(settings) : { sid: callSid, status: "queued" }; },
      end: async (sid, status) => { ends.push({ sid, status }); return options.end ? options.end(sid, status) : { sid, status, duration: "60" }; },
    },
    openLive: () => { const socket = new FakeSocket(); liveSockets.push(socket); return socket; },
    id: () => `identifier-${String(++counter).padStart(8, "0")}`,
    timers: { answerLimitMs: options.answerLimitMs, closeTimeoutMs: options.closeTimeoutMs, greetingTimeoutMs: options.greetingTimeoutMs, retentionMs: options.retentionMs, startupTimeoutMs: options.startupTimeoutMs },
  });
  const callback = (status: string, extra: Record<string, string> = {}) => manager.statusWebhook(manager.getSnapshot()!.localSessionId!, {
    AccountSid: accountSid, CallSid: callSid, To: request.phone, From: config.fromNumber, CallStatus: status, ...extra,
  });
  const connect = () => {
    const media = new FakeSocket();
    manager.attachMedia(manager.getSnapshot()!.localSessionId!, media);
    media.receive({ event: "start", sequenceNumber: "1", streamSid, start: { accountSid, callSid, streamSid, tracks: ["inbound"], mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } } });
    const live = liveSockets[0];
    live.emit("open");
    return { media, live };
  };
  return { manager, creates, ends, liveSockets, callback, connect };
}
function started(live: FakeSocket) { live.receive({ type: "session.started", session: { id: "live-session-test" } }); }
function closed(live: FakeSocket, seconds = 60) { live.receive({ type: "session.closed", reason: "close_requested", usage: { seconds } }); }

test("160-byte mu-law packets preserve FIFO and silence across startup; telemetry distinguishes transport from transcripts", async () => {
  let tick = 0;
  const h = harness({ diagnostics: true, monotonicNow: () => tick });
  await h.manager.start(request);
  const { media, live } = h.connect();
  const payloads = [0xff, 0x11, 0x22, 0x33].map((value) => Buffer.alloc(160, value).toString("base64"));
  const packet = (index: number, sequence: number, chunk = index + 1, timestamp = index * 20) => {
    tick += 20;
    media.receive({ event: "media", sequenceNumber: String(sequence), streamSid, media: { track: "inbound", chunk: String(chunk), timestamp: String(timestamp), payload: payloads[index % 4] } });
  };
  packet(0, 2); packet(1, 3); packet(2, 4);
  assert.equal(live.sent.filter((event) => event.type === "session.input_audio.append").length, 0);
  media.receive({ event: "dtmf", sequenceNumber: "5", streamSid, dtmf: { digit: "1", track: "inbound_track" } });
  tick = 100; started(live);
  packet(3, 6);
  assert.deepEqual(live.sent.filter((event) => event.type === "session.input_audio.append").map((event) => event.audio), payloads);
  let report = h.manager.getDiagnostics().report!;
  assert.equal(report.counters.inputFrames, 4); assert.equal(report.counters.inputSentFrames, 4);
  assert.equal(report.counters.inputBytesReceived, 640); assert.equal(report.counters.inputBytesSent, 640);
  assert.equal(report.counters.inputQueuedFrames, 3); assert.equal(report.counters.inputQueueFlushedFrames, 3);
  assert.equal(report.metrics.inputChunkAudioMs!.mean, 20);
  assert.equal(report.counters.inputSequenceGaps ?? 0, 0, "DTMF/mark event sequences are not mistaken for missing audio");
  assert.equal(report.counters.inputTranscriptEvents ?? 0, 0, "sending audio cannot manufacture evidence of recognition");
  tick = 140;
  h.manager.command(h.manager.getSnapshot()!.localSessionId!, "command-input-age", "commentary", "SYNTHETIC-OPERATOR");
  assert.equal(h.manager.getDiagnostics().report!.metrics.operatorCommandSinceLastInputMs!.mean, 20);
  assert.equal(h.manager.getDiagnostics().report!.counters.operatorCommandsWithoutInput ?? 0, 0);
  packet(1, 8, 6, 100); packet(1, 9, 6, 100); packet(0, 10, 5, 80);
  live.receive({ type: "session.input_transcript.delta", delta: "SYNTHETIC-ONLY", start_ms: 0, end_ms: 20 });
  live.receive({ type: "session.input_transcript.delta", delta: "", start_ms: 20, end_ms: 20 });
  live.receive({ type: "session.input_transcript.delta", delta: "INVALID-SYNTHETIC", start_ms: 30, end_ms: 10 });
  report = h.manager.getDiagnostics().report!;
  assert.equal(report.counters.inputChunkGaps, 1); assert.equal(report.counters.inputDuplicateChunks, 1);
  assert.equal(report.counters.inputTimestampBacksteps, 1); assert.equal(report.counters.inputTimestampGaps, 1);
  assert.equal(report.counters.inputSequenceGaps, 1);
  assert.equal(report.counters.inputTranscriptEvents, 2); assert.equal(report.counters.inputEmptyTranscriptEvents, 1);
  assert.equal(report.counters.inputInvalidTranscriptEvents, 1);
  assert.equal(JSON.stringify(report).includes("SYNTHETIC"), false);
  assert.equal(live.sent.filter((event) => event.type === "session.input_audio.append").length, 7, "diagnostics never reorder, drop or replay packets");
  await h.manager.stop(h.manager.getSnapshot()!.localSessionId!); closed(live);
});

test("startup cancellation and failed flush account for unsent audio without double counting", async () => {
  for (const failFlush of [false, true]) {
    const h = harness({ diagnostics: true });
    await h.manager.start(request); const { media, live } = h.connect();
    const audio = Buffer.alloc(160, 0xff).toString("base64");
    for (let index = 0; index < 3; index++) media.receive({ event: "media", sequenceNumber: String(index + 2), streamSid, media: { track: "inbound", chunk: String(index + 1), timestamp: String(index * 20), payload: audio } });
    if (failFlush) {
      const send = live.send.bind(live); let attempts = 0;
      live.send = (data) => { if (JSON.parse(data).type === "session.input_audio.append" && ++attempts === 2) throw new Error("Synthetic send failure"); send(data); };
      started(live); await delay(0); closed(live);
    } else await h.manager.stop(h.manager.getSnapshot()!.localSessionId!);
    const counters = h.manager.getDiagnostics().report!.counters;
    assert.equal(counters.inputFrames, 3);
    assert.equal(counters.inputSentFrames ?? 0, failFlush ? 1 : 0);
    assert.equal(counters.inputSendFailedFrames ?? 0, failFlush ? 1 : 0);
    assert.equal(counters.inputQueueDiscardedFrames, failFlush ? 1 : 3);
    assert.equal(counters.inputBytesDiscarded, failFlush ? 160 : 480);
    await h.manager.shutdown();
  }
});

test("opt-in diagnostics measure startup, direct forwarding, marks and caption age without exposing call contents", async () => {
  let tick = 100;
  const h = harness({ diagnostics: true, monotonicNow: () => tick });
  await h.manager.start(request);
  tick = 200;
  const { media, live } = h.connect();
  media.receive({ event: "media", streamSid, media: { track: "inbound", payload: "////", timestamp: "0", chunk: "1" } });
  tick = 500; started(live);
  const audio = Buffer.alloc(8000, 0xff).toString("base64");
  tick = 600; live.receive({ type: "session.output_audio.delta", delta: audio });
  assert.deepEqual(media.sent[0], { event: "media", streamSid, media: { payload: audio } });
  assert.equal(media.sent[1].event, "mark");
  const mark = media.sent[1].mark as { name: string };
  tick = 850;
  media.receive({ event: "mark", streamSid: "wrong", mark });
  assert.equal(h.manager.getDiagnostics().report!.pendingMarks, 1);
  media.receive({ event: "mark", streamSid, mark });
  tick = 900;
  live.receive({ type: "session.input_transcript.delta", delta: "PRIVATE-TRANSCRIPT-CANARY", start_ms: 0, end_ms: 200 });
  tick = 1000; h.manager.getSnapshot();
  const report = h.manager.getDiagnostics().report!;
  assert.equal(report.metrics.preSessionQueueWaitMs!.max, 300);
  assert.equal(report.metrics.markRoundTripMs!.mean, 250);
  assert.equal(report.metrics.oldestTranscriptAgeAtSnapshotMs!.max, 100);
  assert.equal(report.counters.inputSentFrames, 1);
  assert.equal(report.metrics.outputChunkAudioMs!.mean, 1000);
  const diagnosticText = JSON.stringify(report);
  for (const secret of ["PRIVATE-TRANSCRIPT-CANARY", request.name, request.phone, request.mission, config.authToken, config.openAiKey, callSid, streamSid]) assert.equal(diagnosticText.includes(secret), false);
  assert.equal(media.sent.some((event) => event.event === "clear"), false);
  await h.manager.stop(h.manager.getSnapshot()!.localSessionId!); closed(live);
  const final = h.manager.getDiagnostics();
  tick = 2000; h.manager.getSnapshot();
  assert.deepEqual(h.manager.getDiagnostics(), final);
  h.manager.archive(h.manager.getSnapshot()!.localSessionId!);
  assert.deepEqual(h.manager.getDiagnostics(), final, "numeric summary remains available after local archive acknowledgement");
});

test("diagnostic mark send failure cannot interrupt normal phone audio", async () => {
  const h = harness({ diagnostics: true });
  await h.manager.start(request);
  const { media, live } = h.connect(); started(live);
  const send = media.send.bind(media);
  media.send = (data) => { if (JSON.parse(data).event === "mark") throw new Error("Probe failed"); send(data); };
  const audio = Buffer.alloc(8000, 0xff).toString("base64");
  live.receive({ type: "session.output_audio.delta", delta: audio });
  assert.equal(h.manager.getSnapshot()!.status, "live");
  assert.equal(media.sent.length, 1);
  assert.equal(h.manager.getDiagnostics().report!.counters.markSendFailures, 1);
  assert.equal(h.manager.getDiagnostics().report!.pendingMarks, 0);
  await h.manager.stop(h.manager.getSnapshot()!.localSessionId!); closed(live);
});

test("phone validation requires explicit confirmation, Turkish mobile allowlist, and ready config without creating paid requests", async () => {
  const h = harness();
  for (const invalid of [{ confirmed: false }, { phone: "+905329999999" }, { phone: "+902121234567" }, { name: "" }, { voice: "bad" }]) {
    await assert.rejects(h.manager.start({ ...request, ...invalid } as PhoneStartRequest), PhoneManagerError);
  }
  assert.equal(h.creates.length, 0);
  const unconfigured = new PhoneManager({ ...config, missing: ["TWILIO_AUTH_TOKEN"] }, { provider: { create: async () => { throw Error("must not run"); }, end: async () => { throw Error("must not run"); } } });
  await assert.rejects(unconfigured.start(request), (error: unknown) => error instanceof PhoneManagerError && error.code === "PHONE_NOT_CONFIGURED");
});

test("recreated phone configuration uses the changed allowlist and rejects former or denied numbers before provider access", async () => {
  const environment = {
    TWILIO_ACCOUNT_SID: accountSid, TWILIO_AUTH_TOKEN: "d".repeat(32),
    TWILIO_PHONE_NUMBER: "+16620000000", OPENAI_API_KEY: "synthetic-only",
    PUBLIC_MEDIA_BASE_URL: "https://synthetic.ngrok.app", TWILIO_ALLOWED_NUMBERS: "+905320000001",
  };
  const original = readPhoneConfig(environment);
  environment.TWILIO_ALLOWED_NUMBERS = "+90 (532) 000-00-02";
  const refreshed = readPhoneConfig(environment);
  assert.deepEqual(original.allowedNumbers, ["+905320000001"], "an old process keeps its startup configuration");
  assert.deepEqual(refreshed.allowedNumbers, ["+905320000002"], "restarting with updated environment creates a fresh list");
  assert.equal(refreshed.missing.length, 0);
  const creates: CreateCallOptions[] = [];
  const manager = new PhoneManager(refreshed, {
    provider: {
      create: async (options) => { creates.push(options); return { sid: callSid, status: "queued" }; },
      end: async (sid, status) => ({ sid, status, duration: "0" }),
    },
  });
  try {
    for (const phone of [original.allowedNumbers[0], "+905320000003"]) {
      await assert.rejects(manager.start({ ...request, phone }), (error: unknown) => error instanceof PhoneManagerError && error.status === 403 && error.code === "PHONE_NOT_ALLOWED");
      assert.equal(creates.length, 0);
      assert.equal(manager.getSnapshot(), null);
    }
    const allowed = validatePhoneAction({ ...request, action: "start", requestId: "00000000-0000-4000-8000-000000000001", phone: " +90 (532) 000-00-02 " });
    if (allowed.action !== "start") throw new Error("Expected a start action");
    await manager.start(allowed);
    assert.equal(creates.length, 1);
    assert.equal(creates[0].to, "+905320000002");
  } finally {
    await manager.shutdown();
  }
});

test("one-click reservation and persistent request tombstones prevent concurrent or retried dialing", async () => {
  let resolve!: (result: CallResult) => void;
  const h = harness({ create: () => new Promise((done) => { resolve = done; }) });
  const first = h.manager.start(request);
  const duplicate = await h.manager.start(request);
  assert.equal(duplicate.phone?.phase, "dialing");
  await assert.rejects(h.manager.start({ ...request, requestId: "different-request" }), /Mevcut telefon/);
  assert.equal(h.creates.length, 1);
  resolve({ sid: callSid, status: "queued" });
  const snapshot = await first;
  await h.manager.stop(snapshot.localSessionId!);
  assert.equal(h.ends[0].status, "canceled");
  h.manager.archive(snapshot.localSessionId!);
  h.manager.archive(snapshot.localSessionId!);
  await assert.rejects(h.manager.start(request), /daha önce işlendi/);
  assert.equal(h.creates.length, 1);
});

test("Twilio request includes signed-callback route, bidirectional stream, hard 120-second provider limit and no recording", async () => {
  const h = harness();
  const state = await h.manager.start({ ...request, limitMinutes: 60 });
  const create = h.creates[0];
  assert.equal(create.timeLimit, 120);
  assert.equal(create.timeout, 30);
  assert.match(create.twiml, /<Connect><Stream url="wss:\/\/davut-example.ngrok.app\/twilio\/media\/identifier-/);
  assert.match(create.twiml, /<Hangup\/>/);
  assert.equal("record" in create, false);
  assert.equal("recordingStatusCallback" in create, false);
  assert.deepEqual(create.statusCallbackEvent, ["initiated", "ringing", "answered", "completed"]);
  assert.equal(state.limitMinutes, 2);
  assert.equal(JSON.stringify(state).includes(config.openAiKey), false);
  assert.equal(JSON.stringify(state).includes(config.authToken), false);
  await h.manager.shutdown();
});

test("phone bridge validates stream identity, opens Live only after answer and gates continuous mu-law audio and one opening on session.started", async () => {
  const h = harness();
  assert.deepEqual(h.manager.getDiagnostics(), { enabled: false, report: null });
  await h.manager.start(request);
  assert.equal(h.liveSockets.length, 0);
  const { media, live } = h.connect();
  assert.equal(h.manager.getSnapshot()!.phone!.phase, "connected");
  const startup = live.sent[0];
  assert.equal(startup.type, "session.start");
  const session = startup.session as Record<string, unknown>;
  assert.equal(session.model, "gpt-live-1");
  assert.deepEqual(session.audio, { format: { type: "audio/pcmu", rate: 8000 }, output: { voice: "cedar" } });
  assert.deepEqual(session.delegation, { type: "client" });
  assert.equal(session.store, false);
  assert.equal("client" in session, false);
  assert.match(String(session.instructions), /gerçek bir dış telefon aramasıdır/);
  assert.doesNotMatch(String(session.instructions), /telefon araması değildir|Alo deme/);
  assert.ok(String(session.instructions).includes(request.mission), "the selected mission reaches the actual telephone Live session");
  assert.ok(String(session.instructions).includes(JSON.stringify(request.name)), "the selected person reaches the actual telephone Live session");
  assert.equal(live.sent.filter((event) => event.type === "session.instructions.append").length, 0, "opening waits for session.started");
  media.receive({ event: "media", streamSid, media: { track: "inbound", payload: "////" } });
  assert.equal(live.sent.length, 1, "audio buffers while session is not ready");
  started(live); started(live);
  const openings = live.sent.filter((event) => event.type === "session.instructions.append");
  assert.equal(openings.length, 1, "duplicate readiness events must not repeat the opening");
  assert.match(String(openings[0].content), /Başlangıç görevindeki üslupla/);
  assert.match(String(openings[0].content), /Oturumdaki açılış kurallarını izle/);
  assert.match(String(openings[0].content), /karşı tarafın ilk sözünü beklemeden konuşmayı sen başlat/);
  assert.match(String(openings[0].content), /mizahını ilk cümleden uygula/);
  assert.match(String(openings[0].content), /Açılışı yineleme/);
  assert.doesNotMatch(String(openings[0].content), /Ahmet|Engin|Ayça|yapay zekâ|döküm|arşiv/);
  assert.deepEqual(live.sent.find((event) => event.type === "session.input_audio.append"), { type: "session.input_audio.append", audio: "////" });
  media.receive({ event: "media", streamSid, media: { track: "inbound", payload: "AAAA" } });
  assert.equal(live.sent.at(-1)?.audio, "AAAA", "silence continues; no turn-based audio commits");
  live.receive({ type: "session.output_audio.delta", delta: "BBBB" });
  assert.deepEqual(media.sent.at(-1), { event: "media", streamSid, media: { payload: "BBBB" } });
  assert.equal(h.manager.getSnapshot()!.greetingStatus, "sent", "audio forwarding does not fabricate hearing or disclosure proof");
  const id = h.manager.getSnapshot()!.localSessionId!;
  await h.manager.stop(id); closed(live);
  assert.equal(h.manager.getSnapshot()!.status, "ended");
});

test("phone readiness initiates exactly one opening without waiting for caller audio, transcript or a greeting acknowledgement", async () => {
  const h = harness();
  const state = await h.manager.start(request);
  const { media, live } = h.connect();
  const openings = () => live.sent.filter((event) => event.type === "session.instructions.append");
  try {
    assert.equal(openings().length, 0, "connecting the media socket alone is not readiness");
    assert.equal(live.sent.filter((event) => event.type === "session.input_audio.append").length, 0);
    assert.equal(h.manager.getSnapshot()!.transcripts.length, 0);

    started(live);
    assert.equal(openings().length, 1, "the ready event sends the opening immediately with no inbound audio or transcript");
    const opening = openings()[0];
    assert.match(String(opening.content), /karşı tarafın ilk sözünü beklemeden konuşmayı sen başlat/);
    assert.equal(h.manager.getSnapshot()!.greetingStatus, "sent", "sending an opening is not proof it has been spoken");
    assert.equal(media.sent.length, 0, "no artificial spoken output is produced by the bridge");
    assert.equal(live.sent.filter((event) => event.type === "session.input_audio.append").length, 0);

    started(live);
    live.receive({ type: "session.instructions.appended", client_event_id: opening.event_id });
    media.receive({ event: "media", streamSid, media: { track: "inbound", payload: "////" } });
    live.receive({ type: "session.input_transcript.delta", delta: "Alo?", start_ms: 0, end_ms: 200 });
    assert.equal(openings().length, 1, "readiness duplicates, acceptance and later input never resend the greeting");
    assert.equal(h.manager.getSnapshot()!.commands[0].status, "accepted");
    assert.equal(h.manager.getSnapshot()!.greetingStatus, "sent", "an API acknowledgement is still not spoken-output evidence");
    assert.equal(h.manager.getSnapshot()!.transcripts.length, 1);
  } finally {
    await h.manager.stop(state.localSessionId!);
    closed(live);
    await h.manager.shutdown();
  }
});

test("stream metadata mismatch closes the call without starting a paid OpenAI session", async () => {
  const h = harness();
  const state = await h.manager.start(request);
  const socket = new FakeSocket(); h.manager.attachMedia(state.localSessionId!, socket);
  socket.receive({ event: "start", streamSid, start: { accountSid, callSid: `CA${"e".repeat(32)}`, streamSid, tracks: ["inbound"], mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } } });
  await delay(0);
  assert.equal(h.liveSockets.length, 0);
  assert.equal(h.ends.length, 1);
  assert.match(h.manager.getSnapshot()!.error!, /kimliği/);
  assert.equal(socket.readyState, 3);
});

test("status callbacks reject wrong identity, ignore regressions, and preserve terminal status", async () => {
  const h = harness(); const state = await h.manager.start(request);
  h.callback("in-progress", { AccountSid: `AC${"f".repeat(32)}` });
  h.callback("in-progress", { To: "+905339999999" });
  assert.equal(h.manager.getSnapshot()!.phone!.phase, "dialing");
  h.callback("ringing", { SequenceNumber: "1" });
  h.callback("in-progress", { SequenceNumber: "2" });
  h.callback("ringing", { SequenceNumber: "1" });
  assert.equal(h.manager.getSnapshot()!.phone!.phase, "connected");
  h.callback("completed", { SequenceNumber: "3", CallDuration: "7" });
  h.callback("in-progress", { SequenceNumber: "4" });
  assert.equal(h.manager.getSnapshot()!.status, "ended");
  assert.equal(h.manager.getSnapshot()!.phone!.twilioDurationSeconds, 7);
  assert.equal(h.ends.length, 0, "already ended calls do not trigger another provider mutation");
  h.manager.archive(state.localSessionId!);
});

test("callbacks and media may precede the REST create response without a second call or lost hangup", async () => {
  let resolve!: (value: CallResult) => void;
  const h = harness({ create: () => new Promise((done) => { resolve = done; }) });
  const pending = h.manager.start(request);
  h.callback("in-progress");
  const { live } = h.connect(); started(live);
  await h.manager.stop(h.manager.getSnapshot()!.localSessionId!);
  closed(live);
  resolve({ sid: callSid, status: "queued" }); await pending;
  assert.equal(h.ends.length, 1);
  assert.equal(h.manager.getSnapshot()!.status, "ended");
});

test("transcript fragments, command acceptance/rejection and cumulative final usage remain separate", async () => {
  const h = harness(); const state = await h.manager.start(request);
  const { live } = h.connect(); started(live);
  const opening = h.manager.getSnapshot()!.commands[0];
  live.receive({ type: "session.instructions.appended", client_event_id: opening.id });
  assert.equal(h.manager.getSnapshot()!.greetingStatus, "sent");
  h.manager.command(state.localSessionId!, "command-0001", "commentary", "Basketbola geç.");
  h.manager.command(state.localSessionId!, "command-0001", "commentary", "Basketbola geç.");
  assert.equal(live.sent.filter((entry) => entry.event_id === "command-0001").length, 1);
  assert.equal(live.sent.at(-1)!.content, "Basketbola geç.");
  live.receive({ type: "session.commentary.appended", client_event_id: "command-0001" });
  h.manager.command(state.localSessionId!, "command-0002", "instructions", "Daha kısa konuş.");
  assert.match(String(live.sent.at(-1)!.content), /Operatör görevi/);
  live.receive({ type: "error", error: { code: "invalid_value", client_event_id: "command-0002", message: "SECRET-DO-NOT-ECHO" } });
  assert.equal(h.manager.getSnapshot()!.commands.at(-1)!.status, "error");
  assert.equal(JSON.stringify(h.manager.getSnapshot()).includes("SECRET-DO-NOT-ECHO"), false);
  const delta = { type: "session.output_transcript.delta", event_id: "transcript1", delta: "Merhaba ", start_ms: 0, end_ms: 1000 };
  live.receive(delta); live.receive(delta);
  live.receive({ type: "session.input_transcript.delta", delta: "Merhaba.", start_ms: 900, end_ms: 1800 });
  assert.equal(h.manager.getSnapshot()!.transcripts.length, 2);
  assert.equal(h.manager.getSnapshot()!.greetingStatus, "output-observed");
  live.receive({ type: "session.usage.updated", usage: { seconds: 12 } });
  live.receive({ type: "session.usage.updated", usage: { seconds: 15 } });
  assert.equal(h.manager.getSnapshot()!.usageSeconds, 15);
  await h.manager.stop(state.localSessionId!);
  live.receive({ type: "session.output_transcript.delta", delta: "Görüşürüz.", start_ms: 1800, end_ms: 2000 });
  closed(live, 16);
  const final = h.manager.getSnapshot()!;
  assert.equal(final.transcripts.length, 3, "closing drains trailing transcript data");
  assert.equal(final.usageSeconds, 16); assert.equal(final.finalUsageConfirmed, true);
  assert.equal(final.phone!.twilioDurationSeconds, 60);
  assert.equal(final.phone!.twilioEstimatedCostUsd, 0.20400000000000001);
});

test("server time limit terminates phone independently of browser or microphone", async () => {
  const h = harness({ answerLimitMs: 10 }); await h.manager.start(request);
  const { live } = h.connect(); started(live);
  await delay(25);
  assert.equal(h.ends.length, 1);
  assert.equal(h.ends[0].status, "completed");
  assert.equal(h.manager.getSnapshot()!.endReason, "time_limit");
  assert.equal(live.sent.at(-1)!.type, "session.close");
  closed(live);
  assert.equal(h.manager.getSnapshot()!.status, "ended");
});

test("failed hangup stays actionable and blocks archive/new calls until retry confirms termination", async () => {
  let attempts = 0;
  const h = harness({ closeTimeoutMs: 10, end: async (sid, status) => {
    if (++attempts === 1) throw Error("secret provider error");
    return { sid, status, duration: "4" };
  } });
  const state = await h.manager.start(request); const { live } = h.connect(); started(live);
  await h.manager.stop(state.localSessionId!); closed(live, 3);
  await delay(15);
  assert.equal(h.manager.getSnapshot()!.status, "ending");
  assert.match(h.manager.getSnapshot()!.error!, /kapandığı doğrulanamadı/);
  assert.throws(() => h.manager.archive(state.localSessionId!), /doğrulanmadan/);
  await assert.rejects(h.manager.start({ ...request, requestId: "request-0002" }), /Mevcut/);
  await h.manager.stop(state.localSessionId!);
  assert.equal(h.ends.length, 2);
  assert.ok(["ended", "error"].includes(h.manager.getSnapshot()!.status));
  h.manager.archive(state.localSessionId!);
});

test("ambiguous paid create never retries or resets; a late signed callback binds and cancels it", async () => {
  const h = harness({ create: async () => { throw Error("network uncertainty"); } });
  const state = await h.manager.start(request);
  assert.equal(state.status, "ending");
  assert.match(state.error!, /başlayıp başlamadığı/);
  assert.throws(() => h.manager.archive(state.localSessionId!), PhoneManagerError);
  await h.manager.start(request); assert.equal(h.creates.length, 1);
  h.callback("ringing"); await delay(0);
  assert.equal(h.ends.length, 1);
  assert.equal(h.ends[0].status, "canceled");
  assert.equal(h.manager.getSnapshot()!.status, "error");
});

test("backpressure stops both transports rather than silently dropping an unbounded audio queue", async () => {
  const h = harness(); await h.manager.start(request); const { live, media } = h.connect(); started(live);
  live.bufferedAmount = 256_001;
  media.receive({ event: "media", streamSid, media: { track: "inbound", payload: "AAAA" } });
  await delay(0);
  assert.equal(h.ends.length, 1);
  assert.equal(media.readyState, 3);
  assert.match(h.manager.getSnapshot()!.error!, /ses sınırı/);
  await h.manager.shutdown();
});

test("finalization timeout releases Live resources and honestly preserves unconfirmed usage", async () => {
  const h = harness({ closeTimeoutMs: 10 }); const state = await h.manager.start(request);
  const { live } = h.connect(); started(live);
  live.receive({ type: "session.usage.updated", usage: { seconds: 3 } });
  await h.manager.stop(state.localSessionId!); await delay(20);
  assert.equal(live.readyState, 3);
  assert.equal(h.manager.getSnapshot()!.finalUsageConfirmed, false);
  assert.equal(h.manager.getSnapshot()!.usageSeconds, 3);
  assert.match(h.manager.getSnapshot()!.error!, /son kullanım bilgisi doğrulanamadı/);
});

test("silent greeting timeout ends the answered call without repeating opening", async () => {
  const h = harness({ greetingTimeoutMs: 10 }); await h.manager.start(request);
  const { live } = h.connect(); started(live);
  await delay(20);
  assert.equal(h.ends.length, 1);
  assert.equal(live.sent.filter((event) => event.type === "session.instructions.append").length, 1);
  assert.match(h.manager.getSnapshot()!.error!, /açılışı doğrulanamadı/);
  closed(live);
});

test("missing credentials allow setup snapshots without instantiating a Twilio request client", () => {
  const manager = new PhoneManager(readPhoneConfig({}));
  assert.equal(manager.getSnapshot(), null);
});

test("terminal RAM retention expires after its bounded window but never expires a possibly active call", async () => {
  const h = harness({ retentionMs: 10 }); const state = await h.manager.start(request);
  await h.manager.stop(state.localSessionId!);
  assert.equal(h.manager.getSnapshot()!.status, "ended");
  await delay(20);
  assert.equal(h.manager.getSnapshot(), null);
  h.manager.archive(state.localSessionId!);
  await assert.rejects(h.manager.start(request), /daha önce işlendi/);

  const uncertain = harness({ retentionMs: 10, closeTimeoutMs: 5, create: async () => { throw new Error("timeout"); } });
  await uncertain.manager.start(request); await delay(20);
  assert.equal(uncertain.manager.getSnapshot()!.status, "ending");
  await uncertain.manager.shutdown();
});

test("an answered callback racing cancellation makes a retry complete the call, preserving accurate stop semantics", async () => {
  const h = harness({ end: async (sid, status) => {
    if (status === "canceled") throw Error("already answered");
    return { sid, status, duration: "2" };
  } });
  const state = await h.manager.start(request);
  await h.manager.stop(state.localSessionId!);
  assert.equal(h.manager.getSnapshot()!.endedAt, null, "unconfirmed hangup must not freeze elapsed duration");
  h.callback("in-progress"); await delay(0);
  assert.deepEqual(h.ends.map((end) => end.status), ["canceled", "completed"]);
  assert.notEqual(h.manager.getSnapshot()!.phone!.answeredAt, null);
  assert.notEqual(h.manager.getSnapshot()!.endedAt, null);
  assert.ok(["ended", "error"].includes(h.manager.getSnapshot()!.status));
});

test("answered call with an unreachable media tunnel is stopped before the full call limit", async () => {
  const h = harness({ startupTimeoutMs: 10 }); await h.manager.start(request);
  h.callback("in-progress"); await delay(20);
  assert.equal(h.liveSockets.length, 0);
  assert.equal(h.ends.length, 1);
  assert.equal(h.ends[0].status, "completed");
  assert.match(h.manager.getSnapshot()!.error!, /ses köprüsü zamanında bağlanmadı/);
});

test("documented Live error closures retain confirmed usage and terminate Twilio with an error outcome", async () => {
  for (const reason of ["connection_lost", "content"]) {
    const h = harness(); await h.manager.start(request);
    const { live } = h.connect(); started(live);
    live.receive({ type: "session.closed", reason, usage: { seconds: 7.5 } });
    await delay(0);
    const final = h.manager.getSnapshot()!;
    assert.equal(final.status, "error");
    assert.equal(final.phone!.phase, "error");
    assert.equal(final.endReason, reason);
    assert.equal(final.error, closedReasonMessage(reason));
    assert.equal(final.usageSeconds, 7.5);
    assert.equal(final.finalUsageConfirmed, true);
    assert.deepEqual(h.ends, [{ sid: callSid, status: "completed" }]);
    assert.equal(live.readyState, 3);
    h.manager.archive(final.localSessionId!);
  }
});

test("late terminal callbacks cannot mutate an archive-ready snapshot or historical cost", async () => {
  let resolve!: (value: CallResult) => void;
  const h = harness({ end: () => new Promise((done) => { resolve = done; }) });
  const state = await h.manager.start(request);
  const { live } = h.connect(); started(live);
  const pendingStop = h.manager.stop(state.localSessionId!);
  h.callback("completed", { CallDuration: "61" });
  closed(live, 60);
  const terminal = h.manager.getSnapshot();
  assert.equal(terminal!.status, "ended");
  h.callback("completed", { CallDuration: "121" });
  h.callback("failed", { CallDuration: "0" });
  resolve({ sid: callSid, status: "completed", duration: "1" });
  await pendingStop;
  assert.deepEqual(h.manager.getSnapshot(), terminal);
  h.manager.archive(state.localSessionId!);
});
