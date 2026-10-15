import assert from "node:assert/strict";
import test from "node:test";
import { LiveSessionController } from "./session-controller";
import { DISCLOSURE_INSTRUCTION, MAX_COMMAND_BYTES, operatorCommandContent, utf8ByteLength } from "./protocol";
import type { LiveCommand, LiveSessionState, LiveTransport, StartSessionOptions, TransportCallbacks } from "./types";

const options: StartSessionOptions = { name: "Ada", mission: "Türkçe sohbet et.", limitMinutes: 10 };

class FakeTransport implements LiveTransport {
  commands: LiveCommand[] = [];
  closed = false;
  mediaReleased = false;
  muted = false;
  signal: AbortSignal | null = null;
  connectResult: Promise<{ sessionId: string }> = Promise.resolve({ sessionId: "live_test" });
  constructor(readonly callbacks: TransportCallbacks) {}
  async connect(_options: StartSessionOptions, signal: AbortSignal) { this.signal = signal; return this.connectResult; }
  send(command: LiveCommand) { if (this.closed) throw new Error("closed"); this.commands.push(command); }
  releaseMedia() { this.mediaReleased = true; }
  close() { this.closed = true; this.releaseMedia(); }
  setMicrophoneMuted(muted: boolean) { this.muted = muted; }
  setVolume() {}
  async resumeAudio() {}
  emit(event: object) { this.callbacks.onEvent(JSON.stringify(event)); }
}

function fixture(config: { closeTimeoutMs?: number; startupTimeoutMs?: number; greetingTimeoutMs?: number; now?: () => number; pending?: Promise<{ sessionId: string }> } = {}) {
  const transports: FakeTransport[] = [];
  const controller = new LiveSessionController({ volume: 0.85 } as HTMLAudioElement, {
    transportFactory: (_audio, callbacks) => {
      const transport = new FakeTransport(callbacks);
      if (config.pending) transport.connectResult = config.pending;
      transports.push(transport);
      return transport;
    },
    enumerateInputs: async () => [{ deviceId: "headset", label: "Bluetooth headset" }],
    ...config,
  });
  return { controller, transports, get transport() { return transports[transports.length - 1]; } };
}

function started(transport: FakeTransport, outputReady = true) {
  if (outputReady) transport.callbacks.onAudioOutputReady(true);
  transport.emit({ type: "session.started", event_id: "started", session: { id: "live_test" } });
}

test("commands wait for session.started and exactly one disclosure is sent", async (t) => {
  const f = fixture(); t.after(() => f.controller.dispose());
  const initial = f.controller.getSnapshot();
  assert.equal(initial, f.controller.getSnapshot());
  await f.controller.start(options);
  f.controller.sendInstruction("Kısa konuş.", "instructions");
  assert.equal(f.transport.commands.length, 0);
  assert.equal(f.controller.getSnapshot().status, "connecting");
  started(f.transport);
  f.transport.emit({ type: "session.started", event_id: "replayed_start", session: { id: "live_test" } });
  assert.equal(f.controller.getSnapshot().status, "live");
  assert.equal(f.transport.commands.length, 1);
  assert.equal(f.transport.commands[0].type, "session.instructions.append");
  assert.equal("delegation_id" in f.transport.commands[0] && f.transport.commands[0].delegation_id, null);
  assert.equal(f.controller.getSnapshot().disclosureStatus, "pending");
});

test("automatic greeting waits for both session.started and the negotiated output path", async (t) => {
  for (const audioFirst of [false, true]) {
    const f = fixture(); t.after(() => f.controller.dispose());
    await f.controller.start(options);
    if (audioFirst) f.transport.callbacks.onAudioOutputReady(true);
    assert.equal(f.transport.commands.length, 0);
    started(f.transport, false);
    assert.equal(f.controller.getSnapshot().status, "live");
    if (!audioFirst) {
      assert.equal(f.transport.commands.length, 0);
      assert.equal(f.controller.getSnapshot().greetingStatus, "waiting");
      f.transport.callbacks.onAudioOutputReady(true);
    }
    assert.equal(f.transport.commands.length, 1);
    assert.equal(f.controller.getSnapshot().greetingStatus, "sent");
    assert.match(f.controller.getSnapshot().message, /bekleniyor/);
    assert.match(DISCLOSURE_INSTRUCTION, /konuşmasını beklemeden hemen/);
    assert.equal(f.transport.muted, false);
    f.transport.callbacks.onConnectionState("disconnected");
    f.transport.callbacks.onAudioOutputReady(false);
    f.transport.callbacks.onConnectionState("connected");
    f.transport.callbacks.onAudioOutputReady(true);
    f.transport.emit({ type: "session.started", event_id: "started_again", session: { id: "live_test" } });
    assert.equal(f.transport.commands.length, 1);
  }
});

test("blocked playback holds the initial greeting until output permission recovers", async (t) => {
  const f = fixture({ greetingTimeoutMs: 5 }); t.after(() => f.controller.dispose());
  await f.controller.start(options);
  f.transport.callbacks.onPlaybackBlocked(true);
  started(f.transport, false);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(f.controller.getSnapshot().greetingStatus, "waiting");
  assert.equal(f.transport.commands.length, 0);
  f.transport.callbacks.onPlaybackBlocked(false);
  f.transport.callbacks.onAudioOutputReady(true);
  assert.equal(f.transport.commands.length, 1);
  f.transport.callbacks.onPlaybackBlocked(false);
  f.transport.callbacks.onAudioOutputReady(true);
  assert.equal(f.transport.commands.length, 1);
});

test("an old playback retry rejection cannot change a closing or replacement session", async (t) => {
  for (const replaceSession of [false, true]) {
    const f = fixture(); t.after(() => f.controller.dispose());
    await f.controller.start(options); started(f.transport);
    let rejectPlayback!: (reason: unknown) => void;
    const pending = new Promise<void>((_resolve, reject) => { rejectPlayback = reject; });
    f.transport.resumeAudio = () => pending;
    const recovery = f.controller.resumeAudio();
    f.controller.stop();
    if (replaceSession) {
      f.transport.emit({ type: "session.closed", reason: "close_requested", usage: { seconds: 4 } });
      assert.equal(f.controller.resetCompletedSession(), true);
      await f.controller.start(options); started(f.transport);
    }
    const snapshot = f.controller.getSnapshot();
    rejectPlayback(new DOMException("Old audio was paused", "AbortError"));
    await recovery;
    assert.equal(f.controller.getSnapshot(), snapshot);
    assert.equal(f.controller.getSnapshot().playbackBlocked, false);
    assert.equal(f.controller.getSnapshot().error, null);
    assert.equal(f.controller.getSnapshot().status, replaceSession ? "live" : "ending");
  }
});

test("greeting acknowledgement alone is not output; a nonempty output transcript is observed separately", async (t) => {
  const f = fixture(); t.after(() => f.controller.dispose());
  await f.controller.start(options); started(f.transport);
  f.transport.emit({ type: "session.instructions.appended", client_event_id: f.transport.commands[0].event_id });
  assert.equal(f.controller.getSnapshot().disclosureStatus, "accepted");
  assert.equal(f.controller.getSnapshot().greetingStatus, "sent");
  f.transport.emit({ type: "session.input_transcript.delta", event_id: "input", delta: "Selam", start_ms: 0, end_ms: 300 });
  f.transport.emit({ type: "session.output_transcript.delta", event_id: "empty", delta: " ", start_ms: 300, end_ms: 400 });
  assert.equal(f.controller.getSnapshot().greetingStatus, "sent");
  f.transport.emit({ type: "session.output_transcript.delta", event_id: "opening", delta: "Merhaba", start_ms: 400, end_ms: 600 });
  assert.equal(f.controller.getSnapshot().greetingStatus, "output-observed");
  assert.equal(f.controller.getSnapshot().greetingError, null);
  assert.doesNotMatch(f.controller.getSnapshot().message, /söylendi|duyuldu|teslim edildi/);
});

test("greeting timeout explains uncertainty and never resends even after delayed readiness or acceptance", async (t) => {
  for (const outputReady of [false, true]) {
    const f = fixture({ greetingTimeoutMs: 5 }); t.after(() => f.controller.dispose());
    await f.controller.start(options); started(f.transport, outputReady);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(f.controller.getSnapshot().greetingStatus, "failed");
    assert.equal(f.controller.getSnapshot().status, "live");
    assert.ok(f.controller.getSnapshot().greetingError);
    f.transport.callbacks.onAudioOutputReady(true);
    f.transport.callbacks.onConnectionState("connected");
    if (outputReady) {
      f.transport.emit({ type: "session.instructions.appended", client_event_id: f.transport.commands[0].event_id });
      assert.equal(f.controller.getSnapshot().greetingStatus, "failed");
      f.transport.emit({ type: "session.output_transcript.delta", delta: "Gecikmiş açılış", start_ms: 0, end_ms: 900 });
      assert.equal(f.controller.getSnapshot().greetingStatus, "output-observed");
      assert.equal(f.controller.getSnapshot().greetingError, null);
    }
    assert.equal(f.transport.commands.length, outputReady ? 1 : 0);
  }
});

test("rejected greeting shows a dedicated failure without automatic retransmission", async (t) => {
  const f = fixture(); t.after(() => f.controller.dispose());
  await f.controller.start(options); started(f.transport);
  f.transport.emit({ type: "error", error: { client_event_id: f.transport.commands[0].event_id, code: "context_length_exceeded" } });
  assert.equal(f.controller.getSnapshot().greetingStatus, "failed");
  assert.equal(f.controller.getSnapshot().disclosureStatus, "error");
  assert.match(f.controller.getSnapshot().greetingError ?? "", /Otomatik açılış isteği iletilemedi/);
  f.transport.callbacks.onAudioOutputReady(true);
  assert.equal(f.transport.commands.length, 1);
});

test("instruction acknowledgements and errors match the correct command and kind", async (t) => {
  const f = fixture(); t.after(() => f.controller.dispose());
  await f.controller.start(options); started(f.transport);
  f.controller.sendInstruction("Daha kısa konuş.", "instructions");
  f.controller.sendInstruction("Görüşmek üzere.", "commentary");
  const [, instruction, commentary] = f.transport.commands;
  f.transport.emit({ type: "session.commentary.appended", client_event_id: instruction.event_id });
  assert.equal(f.controller.getSnapshot().commands[1].status, "pending");
  f.transport.emit({ type: "session.instructions.appended", client_event_id: instruction.event_id });
  f.transport.emit({ type: "error", error: { client_event_id: commentary.event_id, code: "context_length_exceeded", message: "Context rejected. PRIVATE_UPSTREAM_CONTENT" } });
  assert.equal(f.controller.getSnapshot().commands[1].status, "accepted");
  assert.equal(f.controller.getSnapshot().commands[2].status, "error");
  assert.match(f.controller.getSnapshot().error ?? "", /Görüşme bağlamı hizmet sınırını aşıyor/);
  assert.match(f.controller.getSnapshot().commands[2].message ?? "", /context_length_exceeded/);
  assert.doesNotMatch(f.controller.getSnapshot().error ?? "", /PRIVATE_UPSTREAM_CONTENT/);
  assert.equal(f.controller.getSnapshot().status, "live");
});

test("full duplex transcripts retain distinct original fragments and deduplicate event IDs", async (t) => {
  const f = fixture(); t.after(() => f.controller.dispose());
  await f.controller.start(options); started(f.transport);
  const late = { type: "session.input_transcript.delta", event_id: "late", delta: " devam", start_ms: 300, end_ms: 400 };
  f.transport.emit(late);
  f.transport.emit({ type: "session.output_transcript.delta", event_id: "out", delta: "Tabii", start_ms: 150, end_ms: 350 });
  f.transport.emit({ type: "session.input_transcript.delta", event_id: "early", delta: "Evet", start_ms: 100, end_ms: 200 });
  f.transport.emit(late);
  const fragments = f.controller.getSnapshot().transcripts;
  assert.deepEqual(fragments.map((item) => item.id), ["late", "out", "early"]);
  assert.equal(fragments.filter((item) => item.speaker === "interlocutor").map((item) => item.text).join(""), " devamEvet");
});

test("usage is cumulative and graceful close releases mic while awaiting confirmed final usage", async (t) => {
  const f = fixture(); t.after(() => f.controller.dispose());
  await f.controller.start(options); started(f.transport);
  f.transport.emit({ type: "session.usage.updated", usage: { seconds: 12 } });
  f.transport.emit({ type: "session.usage.updated", usage: { seconds: 15 } });
  assert.equal(f.controller.getSnapshot().usageSeconds, 15);
  f.controller.stop();
  assert.equal(f.controller.getSnapshot().status, "ending");
  assert.equal(f.transport.mediaReleased, true);
  assert.equal(f.transport.closed, false);
  assert.equal(f.transport.commands.at(-1)?.type, "session.close");
  f.transport.emit({ type: "session.closed", reason: "close_requested", usage: { seconds: 17 } });
  assert.equal(f.transport.closed, true);
  assert.equal(f.controller.getSnapshot().status, "ended");
  assert.equal(f.controller.getSnapshot().usageSeconds, 17);
  assert.equal(f.controller.getSnapshot().finalUsageConfirmed, true);
  assert.equal(f.controller.getSnapshot().disclosureStatus, "unconfirmed");
});

test("startup cancellation fences delayed transport completion and later session events", async (t) => {
  let resolve!: (value: { sessionId: string }) => void;
  const pending = new Promise<{ sessionId: string }>((done) => { resolve = done; });
  const f = fixture({ pending }); t.after(() => f.controller.dispose());
  const opening = f.controller.start(options);
  f.controller.stop();
  assert.equal(f.transport.signal?.aborted, true);
  assert.equal(f.transport.mediaReleased, true);
  started(f.transport);
  resolve({ sessionId: "stale_session" });
  await opening;
  assert.equal(f.controller.getSnapshot().status, "ended");
  assert.equal(f.controller.getSnapshot().sessionId, null);
  assert.equal(f.transport.commands.length, 0);
});

test("channel failure preserves latest usage and marks outstanding appends unconfirmed", async (t) => {
  const f = fixture(); t.after(() => f.controller.dispose());
  await f.controller.start(options); started(f.transport);
  f.transport.emit({ type: "session.usage.updated", usage: { seconds: 7 } });
  f.transport.callbacks.onFailure("Event channel lost.");
  assert.equal(f.controller.getSnapshot().status, "error");
  assert.equal(f.controller.getSnapshot().usageSeconds, 7);
  assert.equal(f.controller.getSnapshot().finalUsageConfirmed, false);
  assert.equal(f.controller.getSnapshot().commands[0].status, "unconfirmed");
  assert.equal(f.transport.mediaReleased, true);
});

test("close timeout explicitly reports unconfirmed finalization", async (t) => {
  const f = fixture({ closeTimeoutMs: 5 }); t.after(() => f.controller.dispose());
  await f.controller.start(options); started(f.transport); f.controller.stop();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(f.controller.getSnapshot().status, "error");
  assert.match(f.controller.getSnapshot().error ?? "", /Son kullanım bilgisi doğrulanamadı/);
  assert.equal(f.transport.closed, true);
});

test("lowering the duration limit below elapsed time ends the real session", async (t) => {
  let now = 1_000;
  const f = fixture({ now: () => now }); t.after(() => f.controller.dispose());
  await f.controller.start(options); started(f.transport);
  now += 121_000;
  f.controller.setLimitMinutes(2);
  assert.equal(f.controller.getSnapshot().status, "ending");
  assert.equal(f.transport.commands.at(-1)?.type, "session.close");
  assert.equal(f.transport.mediaReleased, true);
});

test("microphone loss closes session and muted input reflects local track control", async (t) => {
  const f = fixture(); t.after(() => f.controller.dispose());
  await f.controller.start(options); started(f.transport);
  f.controller.setMicrophoneMuted(true);
  assert.equal(f.transport.muted, true);
  assert.equal(f.controller.getSnapshot().micMuted, true);
  f.transport.callbacks.onMicrophoneEnded();
  assert.equal(f.controller.getSnapshot().status, "ending");
  assert.match(f.controller.getSnapshot().error ?? "", /Mikrofon bağlantısı kesildi/);
  assert.equal(f.transport.commands.at(-1)?.type, "session.close");
});

test("old sessions cannot overwrite a fresh session", async (t) => {
  const f = fixture(); t.after(() => f.controller.dispose());
  await f.controller.start(options); started(f.transport);
  const old = f.transport;
  old.emit({ type: "session.closed", reason: "close_requested", usage: { seconds: 12 } });
  assert.equal(f.controller.resetCompletedSession(), true);
  await f.controller.start(options); started(f.transport);
  old.emit({ type: "session.usage.updated", usage: { seconds: 999 } });
  old.callbacks.onFailure("stale failure");
  assert.equal(f.controller.getSnapshot().status, "live");
  assert.equal(f.controller.getSnapshot().usageSeconds, null);
  assert.equal(f.controller.getSnapshot().error, null);
});

test("operator tasks are framed as application direction once while speech suggestions remain speakable content", async (t) => {
  const f = fixture(); t.after(() => f.controller.dispose());
  await f.controller.start(options); started(f.transport);
  const task = "Karşı tarafa hangi takımı tuttuğunu sor";
  f.controller.sendInstruction(task, "instructions");
  const command = f.transport.commands[1];
  assert.equal(command.type, "session.instructions.append");
  assert.equal("delegation_id" in command && command.delegation_id, null);
  assert.equal("content" in command && command.content, operatorCommandContent(task, "instructions"));
  assert.equal(f.controller.getSnapshot().commands[1].content, task);
  assert.match("content" in command ? command.content : "", /Operatör görevi/);
  assert.match("content" in command ? command.content : "", /sıradaki doğal fırsatta/);
  f.transport.emit({ type: "session.instructions.appended", client_event_id: command.event_id });
  assert.equal(f.controller.getSnapshot().commands[1].status, "accepted");
  assert.match(f.controller.getSnapshot().commands[1].message ?? "", /uygulandığını.*doğrulamaz/);
  f.controller.sendInstruction("Bu arada sen hangi takımı tutuyorsun?", "commentary");
  assert.deepEqual(f.transport.commands[2], {
    type: "session.commentary.append", event_id: f.controller.getSnapshot().commands[2].id,
    delegation_id: null, content: "Bu arada sen hangi takımı tutuyorsun?",
  });
  assert.equal(f.transport.commands.length, 3);
  f.controller.sendInstruction("x".repeat(MAX_COMMAND_BYTES), "instructions");
  assert.equal(f.transport.commands.length, 3, "overlong wrapped command is not sent or split");
  f.controller.stop();
  f.controller.sendInstruction(task, "instructions");
  assert.equal(f.transport.commands.length, 4, "only the close command is added while ending");
});

test("opening trigger uses initial name context and required disclosures only once", async (t) => {
  const f = fixture(); t.after(() => f.controller.dispose());
  await f.controller.start({ ...options, name: "Ayça ablam", voice: "ripple" });
  assert.equal(f.controller.getSnapshot().participantName, "Ayça ablam");
  assert.equal(f.controller.getSnapshot().voice, "ripple");
  assert.equal(f.controller.getSnapshot().sessionType, "browser");
  assert.ok(f.controller.getSnapshot().localSessionId);
  started(f.transport);
  f.transport.emit({ type: "session.started", event_id: "duplicate_start", session: { id: "live_test" } });
  assert.equal(f.transport.commands.length, 1);
  assert.equal("content" in f.transport.commands[0] && f.transport.commands[0].content, DISCLOSURE_INSTRUCTION);
  assert.match(DISCLOSURE_INSTRUCTION, /kişi adı ve hitabıyla/);
  assert.match(DISCLOSURE_INSTRUCTION, /yapay zekâ/);
  assert.match(DISCLOSURE_INSTRUCTION, /canlı yazıya/);
  assert.match(DISCLOSURE_INSTRUCTION, /yerel arşiv/);
  assert.ok(utf8ByteLength(DISCLOSURE_INSTRUCTION) <= MAX_COMMAND_BYTES);
});

test("terminal snapshot includes late fragments and finalized commands before subscribers archive and reset", async (t) => {
  const f = fixture(); t.after(() => f.controller.dispose());
  await f.controller.start(options); started(f.transport);
  assert.equal(f.controller.resetCompletedSession(), false);
  f.controller.stop();
  assert.equal(f.controller.resetCompletedSession(), false);
  f.transport.emit({ type: "session.output_transcript.delta", event_id: "last_words", delta: " Hoşça kal.", start_ms: 1700, end_ms: 2100 });
  f.transport.emit({ type: "session.usage.updated", usage: { seconds: 21 } });
  let archived = false;
  const unsubscribe = f.controller.subscribe(() => {
    const snapshot = f.controller.getSnapshot();
    if (snapshot.status !== "ended") return;
    assert.equal(snapshot.transcripts[0].text, " Hoşça kal.");
    assert.equal(snapshot.usageSeconds, 22);
    assert.equal(snapshot.commands[0].status, "unconfirmed");
    assert.equal(f.transport.closed, true);
    archived = true;
    assert.equal(f.controller.resetCompletedSession(), true);
  });
  f.transport.emit({ type: "session.closed", reason: "close_requested", usage: { seconds: 22 } });
  unsubscribe();
  assert.equal(archived, true);
  assert.equal(f.controller.getSnapshot().status, "idle");
  assert.deepEqual(f.controller.getSnapshot().transcripts, []);
  assert.deepEqual(f.controller.getSnapshot().commands, []);
  assert.equal(f.controller.getSnapshot().usageSeconds, null);
  assert.equal(f.controller.getSnapshot().startedAt, null);
});

test("completed session remains intact until explicit archival reset and next session rejects delayed old events", async (t) => {
  const f = fixture(); t.after(() => f.controller.dispose());
  f.controller.setVolume(0.6);
  await f.controller.start({ ...options, voice: "stone", limitMinutes: 8 }); started(f.transport);
  const old = f.transport;
  const oldLocalId = f.controller.getSnapshot().localSessionId;
  old.emit({ type: "session.input_transcript.delta", event_id: "old_text", delta: "Önceki sohbet", start_ms: 0, end_ms: 200 });
  old.emit({ type: "session.closed", reason: "close_requested", usage: { seconds: 12 } });
  await f.controller.start(options);
  assert.equal(f.transports.length, 1);
  assert.equal(f.controller.getSnapshot().transcripts[0].text, "Önceki sohbet");
  assert.equal(f.controller.resetCompletedSession(), true);
  assert.equal(f.controller.getSnapshot().voice, "stone");
  assert.equal(f.controller.getSnapshot().limitMinutes, 8);
  assert.equal(f.controller.getSnapshot().volume, 0.6);
  await f.controller.start(options); started(f.transport);
  assert.notEqual(f.controller.getSnapshot().localSessionId, oldLocalId);
  old.emit({ type: "session.input_transcript.delta", event_id: "late_old_text", delta: "Gecikmiş", start_ms: 200, end_ms: 300 });
  old.emit({ type: "session.closed", reason: "connection_lost", usage: { seconds: 999 } });
  assert.equal(f.controller.getSnapshot().status, "live");
  assert.deepEqual(f.controller.getSnapshot().transcripts, []);
  assert.equal(f.controller.getSnapshot().usageSeconds, null);
});

test("failed startup has no started timestamp to archive and can retry", async (t) => {
  const f = fixture(); t.after(() => f.controller.dispose());
  await f.controller.start(options);
  f.transport.callbacks.onFailure("Bağlantı kurulamadı.");
  assert.equal(f.controller.getSnapshot().startedAt, null);
  await f.controller.start(options);
  assert.equal(f.transports.length, 2);
  assert.equal(f.controller.getSnapshot().status, "connecting");
});

test("pagehide publishes captured transcript for synchronous archival before disposing without claiming final usage", async (t) => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const fakeWindow = new EventTarget();
  Object.defineProperty(globalThis, "window", { value: fakeWindow, configurable: true });
  Object.defineProperty(globalThis, "document", { value: new EventTarget(), configurable: true });
  t.after(() => {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
    else Reflect.deleteProperty(globalThis, "document");
  });

  for (const alreadyEnding of [false, true]) {
    const f = fixture();
    await f.controller.start(options); started(f.transport);
    f.transport.emit({ type: "session.input_transcript.delta", event_id: "before_pagehide", delta: "Alınan son sözler", start_ms: 0, end_ms: 900 });
    f.transport.emit({ type: "session.usage.updated", usage: { seconds: 7 } });
    if (alreadyEnding) f.controller.stop();
    const archived: LiveSessionState[] = [];
    f.controller.subscribe(() => {
      const snapshot = f.controller.getSnapshot();
      if (snapshot.status === "error" && snapshot.startedAt !== null) {
        archived.push(snapshot);
        // Exercise both immediate successful persistence/reset and retained
        // live state when storage cannot save during page exit.
        if (!alreadyEnding) assert.equal(f.controller.resetCompletedSession(), true);
      }
    });
    fakeWindow.dispatchEvent(new Event("pagehide"));
    assert.equal(archived.length, 1);
    assert.equal(archived[0].transcripts[0].text, "Alınan son sözler");
    assert.equal(archived[0].usageSeconds, 7);
    assert.equal(archived[0].finalUsageConfirmed, false);
    assert.equal(archived[0].endReason, "page_closed");
    assert.equal(archived[0].commands[0].status, "unconfirmed");
    assert.match(archived[0].error ?? "", /son transkript parçaları ve son kullanım bilgisi doğrulanamadı/);
    assert.equal(f.transport.commands.filter((command) => command.type === "session.close").length, 1);
    assert.equal(f.transport.mediaReleased, true);
    assert.equal(f.transport.closed, true);
    f.transport.emit({ type: "session.input_transcript.delta", event_id: "after_pagehide", delta: "Gecikmiş", start_ms: 900, end_ms: 1000 });
    assert.equal(f.controller.getSnapshot().transcripts.length, alreadyEnding ? 1 : 0);
    assert.equal(archived[0].transcripts[0].text, "Alınan son sözler");
    fakeWindow.dispatchEvent(new Event("pagehide"));
    assert.equal(archived.length, 1);
  }

  const beforeStart = fixture();
  await beforeStart.controller.start(options);
  let archiveCount = 0;
  beforeStart.controller.subscribe(() => {
    if (beforeStart.controller.getSnapshot().startedAt !== null) archiveCount++;
  });
  fakeWindow.dispatchEvent(new Event("pagehide"));
  assert.equal(archiveCount, 0);
  assert.equal(beforeStart.controller.getSnapshot().startedAt, null);
  assert.equal(beforeStart.transport.closed, true);
});

test("fatal closure message is not replaced by an earlier rejected operator command", async (t) => {
  const f = fixture(); t.after(() => f.controller.dispose());
  await f.controller.start(options); started(f.transport);
  f.controller.sendInstruction("Kısa konuş.", "instructions");
  f.transport.emit({ type: "error", error: { client_event_id: f.transport.commands[1].event_id, code: "context_length_exceeded" } });
  assert.match(f.controller.getSnapshot().error ?? "", /Görüşme bağlamı/);
  f.transport.emit({ type: "session.closed", reason: "connection_lost", usage: { seconds: 10 } });
  assert.equal(f.controller.getSnapshot().status, "error");
  assert.equal(f.controller.getSnapshot().endReason, "connection_lost");
  assert.match(f.controller.getSnapshot().error ?? "", /Bağlantı kesildi/);
  assert.doesNotMatch(f.controller.getSnapshot().error ?? "", /Görüşme bağlamı/);
});

test("client delegations get one truthful unavailable result scoped to the task", async (t) => {
  const f = fixture(); t.after(() => f.controller.dispose());
  await f.controller.start(options); started(f.transport);
  const event = { type: "session.delegation.created", delegation: { id: "task_1", type: "delegation", target: "client" }, offset_ms: 12 };
  f.transport.emit({ ...event, event_id: "delegation_1" });
  f.transport.emit({ ...event, event_id: "delegation_1_replay" });
  assert.equal(f.transport.commands.length, 2);
  const result = f.transport.commands[1];
  assert.equal(result.type, "session.commentary.append");
  assert.equal("delegation_id" in result && result.delegation_id, "task_1");
  assert.equal(f.controller.getSnapshot().commands[1].source, "system");
  f.transport.emit({ type: "session.commentary.appended", client_event_id: result.event_id });
  assert.equal(f.controller.getSnapshot().commands[1].status, "accepted");
});
