const POINTS = Object.freeze(["callRequested", "twilioAnswered", "twilioStart", "liveConnectRequested", "liveSocketOpen", "sessionStartSent", "sessionStarted", "firstInputMedia", "firstOutputAudio", "firstInputTranscript", "firstOutputTranscript", "ended"] as const);
const METRICS = Object.freeze([
  "inputForwardMs", "outputForwardMs", "inputArrivalIntervalMs", "inputRelativeArrivalDriftMs",
  "inputChunkAudioMs", "inputTimestampGapMs", "inputTimestampOverlapMs",
  "inputTranscriptTimelineOffsetMs", "outputTranscriptTimelineOffsetMs", "markRoundTripMs",
  "preSessionQueueAudioMs", "preSessionQueueWaitMs", "liveSocketBufferedBytes", "twilioSocketBufferedBytes",
  "outputChunkAudioMs", "snapshotBuildMs", "snapshotIntervalMs", "oldestTranscriptAgeAtSnapshotMs",
  "newestTranscriptAgeAtSnapshotMs", "operatorCommandAckWaitMs", "operatorCommandSinceLastInputMs",
] as const);
const COUNTERS = Object.freeze([
  "inputMediaEvents", "inputIgnoredFrames", "inputInvalidFrames", "inputFrames", "inputSentFrames",
  "inputQueuedFrames", "inputQueueFlushedFrames", "inputQueueDiscardedFrames", "inputSendFailedFrames",
  "inputBytesReceived", "inputBytesSent", "inputBytesDiscarded", "outputFrames",
  "inputChunkGaps", "inputChunkOutOfOrder", "inputDuplicateChunks", "inputInvalidChunks",
  "invalidInputTiming", "inputTimestampBacksteps", "inputTimestampGaps", "inputTimestampOverlaps",
  "inputMissingTimestamps", "inputSequenceGaps", "inputSequenceOutOfOrder", "missingSequence",
  "inputTranscriptEvents", "outputTranscriptEvents", "inputInvalidTranscriptEvents", "outputInvalidTranscriptEvents",
  "inputEmptyTranscriptEvents", "outputEmptyTranscriptEvents",
  "operatorCommandRequests", "operatorCommandSessionMismatch", "operatorCommandRejected", "operatorCommandDuplicates",
  "operatorCommandsSent", "operatorCommentarySent", "operatorInstructionsSent", "operatorCommandsSendFailed",
  "operatorCommandsAccepted", "operatorCommentaryAccepted", "operatorInstructionsAccepted", "operatorCommandsApiErrors",
  "operatorCommandsUnconfirmed", "operatorUnknownAcknowledgements", "operatorCommandsWithoutInput",
  "markSent", "markReceived", "markSendFailures", "unknownMarks", "markCapacitySkipped",
] as const);
export { POINTS as DIAGNOSTIC_POINTS, METRICS as DIAGNOSTIC_METRICS, COUNTERS as DIAGNOSTIC_COUNTERS };
export type DiagnosticPoint = typeof POINTS[number];
export type DiagnosticMetric = typeof METRICS[number];
export type DiagnosticCounter = typeof COUNTERS[number];

interface Aggregate { count: number; min: number; max: number; mean: number; samples: number[] }
export interface DiagnosticSummary { count: number; min: number; max: number; mean: number; p95: number; sampleCount: number }
export interface PhoneDiagnosticReport {
  version: 1;
  finished: 0 | 1;
  elapsedMs: number;
  pendingMarks: number;
  points: Partial<Record<DiagnosticPoint, number>>;
  metrics: Partial<Record<DiagnosticMetric, DiagnosticSummary>>;
  counters: Partial<Record<DiagnosticCounter, number>>;
}

/** Opt-in, in-memory numerical measurements only; no provider events, content or IDs.
 * p95 uses the most recent 512 samples; count/min/max/mean cover all observations.
 * markRoundTripMs includes network AND Twilio playback waiting, not verified hearing.
 * Transcript offsets compare clocks/timelines approximately, not model inference time.
 * Input send counters mean local WebSocket send acceptance, never model reception or comprehension.
 * Timestamp gaps describe media timeline discontinuity, not proven lost speech.
 */
export class PhoneDiagnostics {
  private readonly origin: number;
  private lastClock: number;
  private finishedAt: number | null = null;
  private readonly points: Partial<Record<DiagnosticPoint, number>> = {};
  private readonly metrics: Partial<Record<DiagnosticMetric, Aggregate>> = {};
  private readonly counters: Partial<Record<DiagnosticCounter, number>> = {};
  private inputArrival: number | null = null;
  private sourceOrigin: number | null = null;
  private sourceArrival: number | null = null;
  private lastSource: number | null = null;
  private lastChunk: number | null = null;
  private readonly recentChunks = new Set<number>();
  private lastSequence: number | null = null;
  private inputEndMs: number | null = null;
  private markAudioMs = 0;
  private markSequence = 0;
  private readonly pending = new Map<number, number>();

  constructor(private readonly now: () => number = () => performance.now()) {
    const initial = now();
    this.origin = this.lastClock = Number.isFinite(initial) ? initial : 0;
  }
  private clock(): number {
    if (this.finishedAt !== null) return this.finishedAt;
    const value = this.now();
    if (Number.isFinite(value)) this.lastClock = Math.max(this.lastClock, value);
    return this.lastClock;
  }
  point(name: DiagnosticPoint): void {
    if (this.finishedAt !== null || !POINTS.includes(name) || Object.hasOwn(this.points, name)) return;
    this.points[name] = this.clock() - this.origin;
  }
  observe(name: DiagnosticMetric, value: number): void {
    if (this.finishedAt !== null || !METRICS.includes(name) || !Number.isFinite(value)) return;
    const aggregate = this.metrics[name] ??= { count: 0, min: value, max: value, mean: 0, samples: [] };
    aggregate.count++;
    aggregate.min = Math.min(aggregate.min, value);
    aggregate.max = Math.max(aggregate.max, value);
    aggregate.mean += (value - aggregate.mean) / aggregate.count;
    if (aggregate.samples.length < 512) aggregate.samples.push(value);
    else aggregate.samples[(aggregate.count - 1) % 512] = value;
  }
  increment(name: DiagnosticCounter): void { this.add(name, 1); }
  /** Numeric totals only. Callers never pass provider IDs, contents, or arbitrary keys. */
  count(name: DiagnosticCounter, amount: number): void {
    if (!Number.isSafeInteger(amount) || amount < 0) return;
    this.add(name, amount);
  }
  private add(name: DiagnosticCounter, amount: number): void {
    if (this.finishedAt !== null || !COUNTERS.includes(name)) return;
    const next = (this.counters[name] ?? 0) + amount;
    if (Number.isSafeInteger(next) && next >= 0) this.counters[name] = next;
  }
  /** Twilio sequenceNumber covers ALL stream events, including marks and DTMF, not just media. */
  sequence(sequence: number | null): void {
    if (this.finishedAt !== null) return;
    if (sequence === null || !Number.isSafeInteger(sequence) || sequence < 1) {
      this.increment("missingSequence"); return;
    }
    if (this.lastSequence !== null) {
      if (sequence <= this.lastSequence) { this.increment("inputSequenceOutOfOrder"); return; }
      if (sequence > this.lastSequence + 1) this.count("inputSequenceGaps", sequence - this.lastSequence - 1);
    }
    this.lastSequence = sequence;
  }
  inbound(timestampMs: number | null, chunk: number | null, audioBytes?: number): void {
    if (this.finishedAt !== null) return;
    const arrival = this.clock();
    this.point("firstInputMedia"); this.increment("inputFrames");
    const durationMs = Number.isSafeInteger(audioBytes) && audioBytes! > 0 ? audioBytes! / 8 : null;
    if (durationMs !== null) {
      this.count("inputBytesReceived", audioBytes!);
      this.observe("inputChunkAudioMs", durationMs);
    }
    if (this.inputArrival !== null) this.observe("inputArrivalIntervalMs", arrival - this.inputArrival);
    this.inputArrival = arrival;
    if (timestampMs === null || !Number.isSafeInteger(timestampMs) || timestampMs < 0) {
      this.increment("inputMissingTimestamps");
      this.increment("invalidInputTiming");
      this.inputEndMs = null;
    } else {
      const backstep = this.lastSource !== null && timestampMs < this.lastSource;
      if (backstep) {
        this.increment("inputTimestampBacksteps"); this.increment("invalidInputTiming");
      } else {
        if (this.sourceOrigin === null) { this.sourceOrigin = timestampMs; this.sourceArrival = arrival; }
        this.observe("inputRelativeArrivalDriftMs", (arrival - this.sourceArrival!) - (timestampMs - this.sourceOrigin));
        this.lastSource = timestampMs;
      }
      if (this.inputEndMs !== null && durationMs !== null) {
        const gap = timestampMs - this.inputEndMs;
        if (gap > 0) { this.increment("inputTimestampGaps"); this.observe("inputTimestampGapMs", gap); }
        if (gap < 0) { this.increment("inputTimestampOverlaps"); this.observe("inputTimestampOverlapMs", -gap); }
      }
      this.inputEndMs = durationMs === null ? null : Math.max(this.inputEndMs ?? 0, timestampMs + durationMs);
    }
    if (chunk === null || !Number.isSafeInteger(chunk) || chunk < 1) { this.increment("inputInvalidChunks"); return; }
    // Bounded recent history distinguishes repeated packets from first-time late arrivals.
    if (this.recentChunks.has(chunk)) this.increment("inputDuplicateChunks");
    else {
      this.recentChunks.add(chunk);
      if (this.recentChunks.size > 512) this.recentChunks.delete(this.recentChunks.values().next().value!);
    }
    if (this.lastChunk !== null) {
      if (chunk <= this.lastChunk) {
        this.increment("inputChunkOutOfOrder");
        return;
      }
      if (chunk > this.lastChunk + 1) this.add("inputChunkGaps", chunk - this.lastChunk - 1);
    }
    this.lastChunk = chunk;
  }
  transcript(speaker: "input" | "output", endMs: number | null): void {
    if (this.finishedAt !== null || (speaker !== "input" && speaker !== "output")) return;
    this.point(speaker === "input" ? "firstInputTranscript" : "firstOutputTranscript");
    this.increment(speaker === "input" ? "inputTranscriptEvents" : "outputTranscriptEvents");
    const started = this.points.sessionStarted;
    if (started !== undefined && endMs !== null && Number.isFinite(endMs) && endMs >= 0) {
      this.observe(speaker === "input" ? "inputTranscriptTimelineOffsetMs" : "outputTranscriptTimelineOffsetMs", this.clock() - this.origin - started - endMs);
    }
  }
  /** Call immediately after forwarding audio; send the returned name as a Twilio mark. */
  markAfterAudio(audioMs: number): string | null {
    if (this.finishedAt !== null || !Number.isFinite(audioMs) || audioMs <= 0) return null;
    this.markAudioMs += audioMs;
    if (this.markAudioMs < 1000) return null;
    this.markAudioMs %= 1000;
    if (this.pending.size >= 16) { this.increment("markCapacitySkipped"); return null; }
    const sequence = ++this.markSequence;
    this.pending.set(sequence, this.clock()); this.increment("markSent");
    return `davut-diag-${sequence}`;
  }
  private knownMark(name: string): number | null {
    if (typeof name !== "string" || !/^davut-diag-[1-9]\d{0,14}$/.test(name)) return null;
    const sequence = Number(name.slice(11));
    return this.pending.has(sequence) ? sequence : null;
  }
  acceptMark(name: string): void {
    if (this.finishedAt !== null) return;
    const sequence = this.knownMark(name);
    if (sequence === null) { this.increment("unknownMarks"); return; }
    this.observe("markRoundTripMs", this.clock() - this.pending.get(sequence)!);
    this.pending.delete(sequence); this.increment("markReceived");
  }
  cancelMark(name: string): void {
    if (this.finishedAt !== null) return;
    const sequence = this.knownMark(name);
    if (sequence === null) return;
    this.pending.delete(sequence); this.add("markSent", -1); this.increment("markSendFailures");
  }
  finish(): void {
    if (this.finishedAt !== null) return;
    this.point("ended"); this.finishedAt = this.clock();
  }
  snapshot(): PhoneDiagnosticReport {
    const metrics: PhoneDiagnosticReport["metrics"] = {};
    for (const name of METRICS) {
      const aggregate = this.metrics[name];
      if (!aggregate) continue;
      const sorted = [...aggregate.samples].sort((a, b) => a - b);
      metrics[name] = { count: aggregate.count, min: aggregate.min, max: aggregate.max, mean: aggregate.mean,
        p95: sorted[Math.ceil(sorted.length * 0.95) - 1], sampleCount: sorted.length };
    }
    return { version: 1, finished: this.finishedAt === null ? 0 : 1, elapsedMs: this.clock() - this.origin,
      pendingMarks: this.pending.size, points: { ...this.points }, metrics, counters: { ...this.counters } };
  }
}
