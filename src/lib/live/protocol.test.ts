import assert from "node:assert/strict";
import test from "node:test";
import { DISCLOSURE_INSTRUCTION, MAX_COMMAND_BYTES, operatorCommandByteLength, operatorCommandContent, parseLiveEvent, transcriptFragment, UNAVAILABLE_BACKEND_RESULT, usageSeconds, utf8ByteLength, validateCommandContent, validateOperatorCommandContent } from "./protocol";

test("transcript fragments preserve Turkish text, repeated words, spaces, and timeline", () => {
  const fragment = transcriptFragment({ type: "session.input_transcript.delta", event_id: "evt_1", delta: "  evet evet,  görüşelim", start_ms: 2_000, end_ms: 2_900 }, "fallback");
  assert.deepEqual(fragment, { id: "evt_1", speaker: "interlocutor", text: "  evet evet,  görüşelim", startMs: 2_000, endMs: 2_900 });
  assert.equal(transcriptFragment({ type: "session.output_transcript.delta", delta: "hi", start_ms: 10, end_ms: 2 }, "fallback"), null);
});

test("operator append budgeting includes task context while commentary keeps only suggested speech", () => {
  const task = "Karşı tarafa hangi takımı tuttuğunu sor";
  assert.equal(validateOperatorCommandContent(task, "instructions"), null);
  assert.equal(operatorCommandByteLength(task, "instructions"), utf8ByteLength(operatorCommandContent(task, "instructions")));
  assert.equal(operatorCommandContent(`  ${task}  `, "commentary"), task);
  assert.ok(operatorCommandByteLength(task, "instructions") > utf8ByteLength(task));
  assert.equal(validateOperatorCommandContent("a".repeat(MAX_COMMAND_BYTES), "commentary"), null);
  assert.ok(validateOperatorCommandContent("a".repeat(MAX_COMMAND_BYTES), "instructions"));
  assert.ok(validateOperatorCommandContent("  ", "instructions"));
});

test("protocol rejects malformed JSON and invalid numeric usage without logging content", () => {
  assert.equal(parseLiveEvent("not JSON"), null);
  assert.equal(parseLiveEvent("[]"), null);
  assert.equal(parseLiveEvent('{"type":"unknown.future.event"}')?.type, "unknown.future.event");
  assert.equal(usageSeconds({ usage: { seconds: -1 } }), null);
  assert.equal(usageSeconds({ usage: { seconds: Infinity } }), null);
  assert.equal(usageSeconds({ usage: { seconds: 0 } }), 0);
  assert.equal(usageSeconds({ usage: { seconds: 15.5 } }), 15.5);
});

test("append budget counts UTF-8 bytes, including Turkish, and the disclosure fits", () => {
  assert.equal(utf8ByteLength("ışık"), 7);
  assert.equal(validateCommandContent("a".repeat(MAX_COMMAND_BYTES)), null);
  assert.match(validateCommandContent("ğ".repeat(251)) ?? "", /500/);
  assert.ok(utf8ByteLength(DISCLOSURE_INSTRUCTION) <= MAX_COMMAND_BYTES);
  assert.equal(validateCommandContent(DISCLOSURE_INSTRUCTION), null);
  assert.equal(validateCommandContent(UNAVAILABLE_BACKEND_RESULT), null);
});
