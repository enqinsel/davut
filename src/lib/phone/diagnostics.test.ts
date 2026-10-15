import assert from "node:assert/strict";
import test from "node:test";
import { PhoneDiagnostics, type DiagnosticCounter, type DiagnosticMetric, type DiagnosticPoint } from "./diagnostics";

function harness() {
  let now = 100_000;
  const diagnostics = new PhoneDiagnostics(() => now);
  return { diagnostics, advance: (ms: number) => { now += ms; } };
}

test("diagnostic milestones are monotonic relative offsets and first observation wins", () => {
  const { diagnostics: d, advance } = harness();
  d.point("callRequested"); advance(70); d.point("sessionStarted");
  advance(10); d.point("sessionStarted"); advance(-50); d.point("firstOutputAudio");
  assert.deepEqual(d.snapshot().points, { callRequested: 0, sessionStarted: 70, firstOutputAudio: 70 });
});

test("inbound drift is relative to the first source timestamp, not an absolute network latency", () => {
  const { diagnostics: d, advance } = harness();
  d.inbound(9_000, 1); advance(25); d.inbound(9_020, 2);
  advance(15); d.inbound(9_040, 5); advance(10); d.inbound(9_020, 4);
  const report = d.snapshot();
  assert.equal(report.metrics.inputRelativeArrivalDriftMs?.min, 0);
  assert.equal(report.metrics.inputRelativeArrivalDriftMs?.max, 5);
  assert.equal(report.metrics.inputArrivalIntervalMs?.count, 3);
  assert.equal(report.counters.inputFrames, 4);
  assert.equal(report.counters.inputChunkGaps, 2);
  assert.equal(report.counters.inputChunkOutOfOrder, 1);
  assert.equal(report.counters.invalidInputTiming, 1);
});

test("transcript timeline offsets remain signed and input/output are measured separately", () => {
  const { diagnostics: d, advance } = harness();
  advance(100); d.point("sessionStarted"); advance(300);
  d.transcript("output", 500); d.transcript("input", 200);
  advance(200); d.transcript("output", 600);
  const report = d.snapshot();
  assert.equal(report.metrics.outputTranscriptTimelineOffsetMs?.min, -200);
  assert.equal(report.metrics.outputTranscriptTimelineOffsetMs?.max, -100);
  assert.equal(report.metrics.inputTranscriptTimelineOffsetMs?.mean, 100);
  assert.equal(report.points.firstOutputTranscript, 400);
  assert.equal(report.points.firstInputTranscript, 400);
  assert.equal(report.counters.inputTranscriptEvents, 1);
  assert.equal(report.counters.outputTranscriptEvents, 2);
});

test("160-byte G.711 packets account for 20 ms each without treating transcripts as audio receipts", () => {
  const { diagnostics: d, advance } = harness();
  for (let frame = 0; frame < 50; frame++) {
    d.inbound(frame * 20, frame + 1, 160);
    d.increment("inputSentFrames"); d.count("inputBytesSent", 160);
    advance(20);
  }
  const report = d.snapshot();
  assert.equal(report.counters.inputFrames, 50);
  assert.equal(report.counters.inputSentFrames, 50);
  assert.equal(report.counters.inputBytesReceived, 8000);
  assert.equal(report.counters.inputBytesSent, 8000);
  assert.equal(report.metrics.inputChunkAudioMs?.mean, 20);
  assert.equal(report.counters.inputTimestampGaps, undefined);
  assert.equal(report.counters.inputTimestampOverlaps, undefined);
  assert.equal(report.counters.inputTranscriptEvents, undefined, "sending bytes is not proof of transcription or understanding");
});

test("packet diagnostics distinguish gaps, repeated chunks, late arrivals and missing metadata", () => {
  const { diagnostics: d, advance } = harness();
  d.inbound(0, 1, 160); advance(20);
  d.inbound(20, 2, 160); advance(40);
  d.inbound(60, 4, 160); // A 20 ms gap and one skipped chunk are observations, not permanent loss proof.
  d.inbound(60, 4, 160); // Exact repetition.
  d.inbound(40, 3, 160); // First-time late arrival.
  d.inbound(20, 2, 160); // A non-adjacent repeat also counts.
  d.inbound(null, null, 160);
  d.inbound(100, 6, 160); // Missing timestamp breaks the span baseline rather than inventing a gap.
  const report = d.snapshot();
  assert.equal(report.counters.inputFrames, 8);
  assert.equal(report.counters.inputBytesReceived, 1280);
  assert.equal(report.counters.inputChunkGaps, 2);
  assert.equal(report.counters.inputChunkOutOfOrder, 3);
  assert.equal(report.counters.inputDuplicateChunks, 2);
  assert.equal(report.counters.inputInvalidChunks, 1);
  assert.equal(report.counters.inputTimestampGaps, 1);
  assert.equal(report.metrics.inputTimestampGapMs?.mean, 20);
  assert.equal(report.counters.inputTimestampOverlaps, 3);
  assert.equal(report.counters.inputTimestampBacksteps, 2);
  assert.equal(report.counters.inputMissingTimestamps, 1);
  assert.equal(report.counters.invalidInputTiming, 3);
});

test("sequence numbers include interleaved non-audio events and never imply missing audio by themselves", () => {
  const { diagnostics: d } = harness();
  d.sequence(1); // start
  d.sequence(2); d.inbound(0, 1, 160);
  d.sequence(3); // mark
  d.sequence(4); // dtmf
  d.sequence(5); d.inbound(20, 2, 160);
  assert.equal(d.snapshot().counters.inputSequenceGaps, undefined);
  assert.equal(d.snapshot().counters.inputChunkGaps, undefined);
  d.sequence(7); d.sequence(6); d.sequence(7); d.sequence(null); d.sequence(0);
  assert.equal(d.snapshot().counters.inputSequenceGaps, 1);
  assert.equal(d.snapshot().counters.inputSequenceOutOfOrder, 2);
  assert.equal(d.snapshot().counters.missingSequence, 2);
  assert.equal(d.snapshot().counters.inputFrames, 2);
});

test("numeric command and queue totals reject invalid amounts, contents and overflow", () => {
  const { diagnostics: d } = harness();
  d.count("inputQueuedFrames", 3); d.count("inputQueueFlushedFrames", 2); d.count("inputQueueDiscardedFrames", 1);
  d.count("inputBytesDiscarded", 160);
  d.increment("operatorCommandRequests"); d.increment("operatorCommentarySent");
  d.increment("operatorCommandsAccepted"); d.observe("operatorCommandAckWaitMs", 35);
  for (const value of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "secret-content"]) {
    d.count("operatorCommandRequests", value as number);
  }
  d.count("inputBytesReceived", Number.MAX_SAFE_INTEGER); d.count("inputBytesReceived", 1);
  d.count("secret-command" as DiagnosticCounter, 1);
  const report = d.snapshot();
  assert.equal(report.counters.operatorCommandRequests, 1);
  assert.equal(report.counters.inputBytesReceived, Number.MAX_SAFE_INTEGER);
  assert.equal(report.counters.inputQueueDiscardedFrames, 1);
  assert.equal(report.metrics.operatorCommandAckWaitMs?.mean, 35);
  assert.doesNotMatch(JSON.stringify(report), /secret-content|secret-command/);
});

test("marks follow forwarded audio cadence with bounded pending state and known acknowledgements only", () => {
  const { diagnostics: d, advance } = harness();
  for (let i = 0; i < 49; i++) assert.equal(d.markAfterAudio(20), null);
  const first = d.markAfterAudio(20)!;
  assert.equal(first, "davut-diag-1");
  advance(275); d.acceptMark(first); d.acceptMark(first); d.acceptMark("untrusted-private-text");
  assert.equal(d.snapshot().metrics.markRoundTripMs?.mean, 275);
  assert.equal(d.snapshot().counters.markReceived, 1);
  assert.equal(d.snapshot().counters.unknownMarks, 2);
  for (let i = 0; i < 16; i++) assert.ok(d.markAfterAudio(1000));
  assert.equal(d.markAfterAudio(1000), null);
  assert.equal(d.snapshot().pendingMarks, 16);
  assert.equal(d.snapshot().counters.markCapacitySkipped, 1);
});

test("failed mark sends can be canceled without counting a playback acknowledgement", () => {
  const { diagnostics: d } = harness();
  const name = d.markAfterAudio(1000)!;
  d.cancelMark(name); d.cancelMark(name); d.acceptMark(name);
  const report = d.snapshot();
  assert.equal(report.pendingMarks, 0);
  assert.equal(report.counters.markSent, 0);
  assert.equal(report.counters.markSendFailures, 1);
  assert.equal(report.counters.markReceived, undefined);
  assert.equal(report.metrics.markRoundTripMs, undefined);
});

test("aggregates retain at most 512 samples with lifetime count/min/max/mean", () => {
  const { diagnostics: d } = harness();
  for (let i = 1; i <= 1024; i++) d.observe("inputForwardMs", i);
  assert.deepEqual(d.snapshot().metrics.inputForwardMs, {
    count: 1024, min: 1, max: 1024, mean: 512.5, p95: 999, sampleCount: 512,
  });
});

test("finish freezes all measurements and returned snapshots cannot mutate internal state", () => {
  const { diagnostics: d, advance } = harness();
  d.point("sessionStarted"); d.inbound(0, 1); d.markAfterAudio(1000);
  advance(50); d.finish(); const report = d.snapshot();
  advance(1000); d.inbound(20, 2); d.transcript("input", 0); d.acceptMark("davut-diag-1");
  d.cancelMark("davut-diag-1"); d.increment("outputFrames"); d.observe("outputForwardMs", 100);
  d.point("firstOutputAudio"); assert.equal(d.markAfterAudio(1000), null); d.finish();
  assert.deepEqual(d.snapshot(), report);
  report.points.ended = 999; report.counters.inputFrames = 999;
  report.metrics.inputRelativeArrivalDriftMs!.mean = 999;
  assert.equal(d.snapshot().points.ended, 50);
  assert.equal(d.snapshot().counters.inputFrames, 1);
  assert.equal(d.snapshot().metrics.inputRelativeArrivalDriftMs?.mean, 0);
});

test("invalid values and untrusted keys are discarded; exported report contains numeric leaves only", () => {
  const { diagnostics: d } = harness();
  for (const name of ["private-transcript", "__proto__", "constructor"]) {
    d.point(name as DiagnosticPoint); d.observe(name as DiagnosticMetric, 1); d.increment(name as DiagnosticCounter);
  }
  d.observe("inputForwardMs", NaN); d.observe("outputForwardMs", Infinity);
  d.transcript("secret" as "input", 0); d.inbound(null, null);
  assert.equal(d.markAfterAudio(NaN), null); assert.equal(d.markAfterAudio(-1), null);
  const report = d.snapshot();
  const serialized = JSON.stringify(report);
  assert.ok(!serialized.includes("private-transcript")); assert.ok(!serialized.includes("secret"));
  assert.deepEqual(report.metrics, {});
  const check = (value: unknown): void => {
    if (value && typeof value === "object") { for (const item of Object.values(value)) check(item); }
    else assert.ok(typeof value === "number" && Number.isFinite(value));
  };
  check(report);
});
