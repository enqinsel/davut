import assert from "node:assert/strict";
import test from "node:test";
import { groupTranscriptTurns, transcriptTimestamp } from "./transcript-turns";
import type { TranscriptFragment } from "./types";

function fragment(id: string, text: string, startMs: number, endMs: number, speaker: TranscriptFragment["speaker"] = "davut"): TranscriptFragment {
  return { id, text, startMs, endMs, speaker };
}

test("small word fragments become readable exact text without inserted spaces or lost repetitions", () => {
  const fragments = [
    fragment("1", "Bu ar", 28_200, 28_400), fragment("2", "ada sen", 28_400, 28_600),
    fragment("3", " hangi", 28_600, 28_800), fragment("4", " futbol", 28_800, 29_000),
    fragment("5", " takımını tutuyorsun? Evet evet.  ", 29_000, 30_000),
  ];
  const original = structuredClone(fragments);
  assert.deepEqual(groupTranscriptTurns(fragments), [fragment("1", "Bu arada sen hangi futbol takımını tutuyorsun? Evet evet.  ", 28_200, 30_000)]);
  assert.deepEqual(fragments, original);
});

test("timestamps rather than delivery order sort late fragments and stable ties", () => {
  const fragments = [fragment("3", "din!", 400, 600), fragment("1", "Hoş ", 0, 200), fragment("2", "gel", 200, 400)];
  assert.equal(groupTranscriptTurns(fragments)[0].text, "Hoş geldin!");
  assert.deepEqual(groupTranscriptTurns([fragment("a", "İlk", 1, 2), fragment("b", "İkinci", 1, 2, "interlocutor")]).map((entry) => entry.id), ["a", "b"]);
});

test("speaker changes and overlaps never combine separate speakers or reorder acknowledgments", () => {
  const fragments = [
    fragment("1", "Ben bugün", 0, 1800, "interlocutor"),
    fragment("2", "Hı hı.", 900, 2000),
    fragment("3", " parka gittim.", 1200, 2300, "interlocutor"),
  ];
  assert.deepEqual(groupTranscriptTurns(fragments), fragments);
});

test("sentence punctuation plus a timeline pause separates two answers by one speaker", () => {
  const fragments = [
    fragment("1", "Bir saniye düşünüyorum...", 34_000, 36_000, "interlocutor"),
    fragment("2", "Galatasaray'ı tutuyorum.", 54_000, 56_000, "interlocutor"),
    fragment("3", " Bu yıl da maçlara gidiyorum.", 56_300, 58_000, "interlocutor"),
  ];
  const grouped = groupTranscriptTurns(fragments);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[1].startMs, 54_000);
  assert.equal(grouped[1].text, "Galatasaray'ı tutuyorum. Bu yıl da maçlara gidiyorum.");
});

test("short pauses do not split unfinished sentences and long pauses never cut a word", () => {
  assert.equal(groupTranscriptTurns([fragment("1", "Dün", 0, 200), fragment("2", " parka gittim.", 2200, 4000)]).length, 1);
  assert.equal(groupTranscriptTurns([fragment("1", "Mer", 0, 200), fragment("2", "haba!", 20_000, 21_000)])[0].text, "Merhaba!");
  assert.equal(groupTranscriptTurns([fragment("1", "Dün parka gittim", 0, 200), fragment("2", " Şimdi yeni konu", 20_000, 21_000)]).length, 2);
});

test("long paragraphs break at sentence boundaries, not a hard character or time slice", () => {
  const sentence = "Bu konuşma uzun bir cümleyle devam ediyor. ";
  const long = sentence.repeat(17);
  const grouped = groupTranscriptTurns([fragment("1", long, 0, 1000), fragment("2", "Yeni paragraf başlıyor.", 1000, 2000)]);
  assert.equal(grouped.length, 2);
  assert.equal(grouped.map((entry) => entry.text).join(""), `${long}Yeni paragraf başlıyor.`);
  const unfinished = "kelime ".repeat(120) + "deva";
  assert.equal(groupTranscriptTurns([fragment("1", unfinished, 0, 1000), fragment("2", "m ediyor.", 1000, 2000)])[0].text, `${unfinished}m ediyor.`);
});

test("empty input and empty deltas retain exact content without phantom text", () => {
  assert.deepEqual(groupTranscriptTurns([]), []);
  const fragments = [fragment("1", "", 0, 0), fragment("2", "  ", 0, 10), fragment("3", "İyi 👋", 10, 20)];
  assert.equal(groupTranscriptTurns(fragments).map((entry) => entry.text).join(""), "  İyi 👋");
});

test("transcript timestamps show each paragraph start in minute and second precision", () => {
  assert.equal(transcriptTimestamp(28_999), "00:28");
  assert.equal(transcriptTimestamp(61_200), "01:01");
  assert.equal(transcriptTimestamp(3_601_000), "60:01");
});
