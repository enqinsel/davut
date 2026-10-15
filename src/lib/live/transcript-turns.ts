import type { TranscriptFragment } from "./types";

const SENTENCE_PAUSE_MS = 1_200;
const LONG_PAUSE_MS = 8_000;
const PARAGRAPH_CHARACTERS = 650;
const sentenceEnding = /[.!?…][\])}"'»”’]*\s*$/u;

/**
 * Display paragraphs, not API-confirmed turns. GPT-Live has timestamped deltas,
 * but no conversational turn ID or completion event:
 * https://developers.openai.com/api/docs/guides/live-conversations#transcript-deltas
 *
 * Keep every character (including spaces and repetitions) and the original
 * archive fragments. Sort by session time, never arrival-time gaps. Speaker
 * switches always start a new paragraph, including overlapping speech. Within
 * one speaker use sentence endings, timeline pauses and a soft paragraph size;
 * a time gap alone must not split a word or join unrelated sentences.
 */
export function groupTranscriptTurns(fragments: readonly TranscriptFragment[]): TranscriptFragment[] {
  const chronological = fragments.toSorted((left, right) => left.startMs - right.startMs);
  const paragraphs: TranscriptFragment[] = [];
  for (const fragment of chronological) {
    const previous = paragraphs.at(-1);
    if (!previous || previous.speaker !== fragment.speaker) {
      paragraphs.push({ ...fragment });
      continue;
    }

    const gapMs = fragment.startMs - previous.endMs;
    const endsSentence = sentenceEnding.test(previous.text);
    const wordBoundary = /\s$/u.test(previous.text) || /^\s/u.test(fragment.text) || endsSentence;
    const sentenceBreak = endsSentence && (gapMs >= SENTENCE_PAUSE_MS || previous.text.length >= PARAGRAPH_CHARACTERS);
    const pauseBreak = gapMs >= LONG_PAUSE_MS && wordBoundary;
    const explicitParagraph = /\n\s*\n/u.test(previous.text.slice(-3)) || /^\n\s*\n/u.test(fragment.text);
    if (sentenceBreak || pauseBreak || explicitParagraph) {
      paragraphs.push({ ...fragment });
    } else {
      previous.text += fragment.text;
      previous.endMs = Math.max(previous.endMs, fragment.endMs);
    }
  }
  return paragraphs;
}

/** Start time only; raw millisecond intervals remain in the stored fragments. */
export function transcriptTimestamp(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return `${Math.floor(seconds / 60).toString().padStart(2, "0")}:${(seconds % 60).toString().padStart(2, "0")}`;
}
