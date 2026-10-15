import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, readdir, readFile, writeFile, lstat, rm, symlink, unlink, mkdir, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { LocalRecordingService } from "./local-recording-service";

const ffmpegMissing = "/nonexistent/davut-ffmpeg";
const caller = Buffer.alloc(160, 0x00).toString("base64");
const davut = Buffer.alloc(160, 0x80).toString("base64");
const callSid = `CA${"a".repeat(32)}`;
async function setup(ffmpegPath = ffmpegMissing, maxQueuedBytes?: number) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "davut-local-recording-"));
  const directory = join(root, "recordings");
  let clock = 0;
  const service = new LocalRecordingService({ directory, ffmpegPath, monotonicNow: () => clock, now: () => 100000 + clock, maxQueuedBytes });
  await service.initialize();
  return { root, directory, service, time: (value: number) => { clock = value; }, cleanup: async () => { await service.shutdown(); await rm(root, { recursive: true, force: true }); } };
}
function sample(wav: Uint8Array, ms: number, channel: 0 | 1): number {
  return Buffer.from(wav).readInt16LE(44 + Math.round(ms * 8) * 4 + channel * 2);
}

test("disabled recording creates neither folder nor audio; initialization is lazy", async () => {
  const f = await setup();
  try { assert.deepEqual(f.service.list(), []); assert.deepEqual(await readdir(f.root), []); }
  finally { await f.cleanup(); }
});

test("two mu-law sources occupy distinct stereo channels; initial silence, gaps and overlap are retained", async () => {
  const f = await setup(); const id = randomUUID();
  try {
    await f.service.reserve(id); f.service.bindCall(id, callSid); f.service.start(id);
    f.time(100); f.service.output(id, davut);
    f.time(110); f.service.input(id, caller, 0); // first packet spans 90–110 ms
    f.time(210); f.service.input(id, caller, 100); // spans 190–210 ms, preserving the gap
    f.time(240); const record = await f.service.stop(id);
    assert.equal(record.status, "completed"); assert.equal(record.format, "wav"); assert.equal(record.channels, 2);
    assert.match(record.warning!, /FFmpeg/);
    const media = await f.service.media(id, 2);
    assert.equal(media.contentType, "audio/wav");
    const wav = Buffer.from(media.bytes);
    assert.equal(wav.toString("ascii", 0, 4), "RIFF"); assert.equal(wav.readUInt16LE(22), 2); assert.equal(wav.readUInt32LE(24), 8000);
    assert.equal(sample(wav, 10, 0), 0); assert.equal(sample(wav, 10, 1), 0);
    assert.equal(sample(wav, 95, 0), -32124); assert.equal(sample(wav, 95, 1), 0);
    assert.equal(sample(wav, 105, 0), -32124); assert.equal(sample(wav, 105, 1), 32124);
    assert.equal(sample(wav, 115, 0), 0); assert.equal(sample(wav, 115, 1), 32124);
    assert.equal(sample(wav, 150, 0), 0); assert.equal(sample(wav, 150, 1), 0);
    assert.equal(sample(wav, 200, 0), -32124); assert.equal(sample(wav, 200, 1), 0);
    assert.equal(record.callSid, callSid); assert.equal(record.recordingSid, null);
  } finally { await f.cleanup(); }
});

test("queued output is serialized by its estimated playout duration, then cropped at disconnect", async () => {
  const f = await setup(); const id = randomUUID();
  try {
    await f.service.reserve(id); f.service.start(id); f.time(10);
    f.service.output(id, davut); f.service.output(id, caller); // 10–30 then 30–50
    f.time(40); f.service.markEnded(id, true, true); f.service.markEnded(id, true);
    const record = await f.service.stop(id); const media = await f.service.media(id, 2);
    assert.equal(record.partial, true); assert.equal(record.durationSeconds, 0.04);
    assert.equal(sample(media.bytes, 20, 1), 32124); assert.equal(sample(media.bytes, 35, 1), -32124);
    assert.equal(media.bytes.length, 44 + 40 * 8 * 4);
  } finally { await f.cleanup(); }
});

test("clear removes pending output while preserving inbound overlap and later output", async () => {
  const f = await setup(); const id = randomUUID();
  try {
    await f.service.reserve(id); f.service.start(id); f.time(10);
    f.service.output(id, Buffer.alloc(800, 0x80).toString("base64")); // output 10–110
    f.time(50); f.service.clear(id);
    f.time(60); f.service.input(id, caller, 0); // input 40–60
    f.time(80); f.service.output(id, caller); f.time(120); await f.service.stop(id);
    const media = await f.service.media(id, 2);
    assert.equal(sample(media.bytes, 45, 0), -32124); assert.equal(sample(media.bytes, 45, 1), 32124);
    assert.equal(sample(media.bytes, 55, 0), -32124); assert.equal(sample(media.bytes, 55, 1), 0);
    assert.equal(sample(media.bytes, 70, 1), 0); assert.equal(sample(media.bytes, 90, 1), -32124);
  } finally { await f.cleanup(); }
});

test("stop is idempotent; later audio and call-end do not recreate or extend a recording", async () => {
  const f = await setup(); const id = randomUUID();
  try {
    await f.service.reserve(id); f.service.start(id); f.time(20); f.service.input(id, caller, 0);
    f.time(30); const first = await f.service.stop(id); const before = await f.service.media(id, 2);
    f.time(100); f.service.start(id); f.service.input(id, caller, 80); f.service.output(id, davut); f.service.markEnded(id, true);
    assert.deepEqual(await f.service.stop(id), first); assert.deepEqual((await f.service.media(id, 2)).bytes, before.bytes);
    await assert.rejects(f.service.reserve(id), /zaten/);
  } finally { await f.cleanup(); }
});

test("bounded capture backlog fails recording truthfully without throwing or delaying the live path", async () => {
  const f = await setup(ffmpegMissing, 1); const id = randomUUID();
  try {
    await f.service.reserve(id); f.service.start(id); f.time(20);
    assert.doesNotThrow(() => f.service.input(id, caller, 0));
    const record = await f.service.stop(id);
    assert.equal(record.partial, true); assert.notEqual(record.status, "completed"); assert.match(record.error!, /tampon/);
  } finally { await f.cleanup(); }
});

test("unanswered calls produce absent state, never fake playable audio", async () => {
  const f = await setup(); const id = randomUUID();
  try { await f.service.reserve(id); f.service.markEnded(id, false); assert.equal((await f.service.stop(id)).status, "absent"); await assert.rejects(f.service.media(id, 2), /hazır/); }
  finally { await f.cleanup(); }
});

test("completed metadata survives restart without conversion or provider calls", async () => {
  const f = await setup(); const id = randomUUID();
  try {
    await f.service.reserve(id); f.service.bindCall(id, callSid); f.service.start(id); f.time(20); f.service.input(id, caller, 0); f.time(30); await f.service.stop(id);
    const next = new LocalRecordingService({ directory: f.directory, ffmpegPath: ffmpegMissing }); await next.initialize();
    assert.equal(next.list().length, 1); assert.equal(next.get(id)?.callSid, callSid); assert.equal((await next.media(id, 2)).contentType, "audio/wav"); await next.shutdown();
    const serialized = await readFile(join(f.directory, id, "metadata.json"), "utf8");
    assert.ok(!serialized.includes("base64")); assert.ok(!serialized.includes("phoneNumber"));
    assert.equal((await lstat(f.directory)).mode & 0o777, 0o700); assert.equal((await lstat(join(f.directory, id))).mode & 0o777, 0o700);
    for (const name of await readdir(join(f.directory, id))) assert.equal((await lstat(join(f.directory, id, name))).mode & 0o777, 0o600);
  } finally { await f.cleanup(); }
});

test("interrupted journals recover partial WAV after restart and ignore torn final packets", async () => {
  const f = await setup(); const id = randomUUID();
  try {
    await f.service.reserve(id); f.service.start(id); f.time(20); f.service.input(id, caller, 0); f.time(30); await f.service.stop(id);
    const manifestPath = join(f.directory, id, "metadata.json"); const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.status = "in-progress"; manifest.stopped = false; manifest.format = null; await writeFile(manifestPath, JSON.stringify(manifest));
    await writeFile(join(f.directory, id, "audio.journal"), Buffer.from([1, 2, 3]), { flag: "a" });
    await unlink(join(f.directory, id, "audio.wav"));
    const next = new LocalRecordingService({ directory: f.directory, ffmpegPath: ffmpegMissing }); await next.initialize(); await next.shutdown();
    assert.equal(next.get(id)?.status, "completed"); assert.equal(next.get(id)?.partial, true); assert.equal(next.get(id)?.durationSeconds, 0.02);
    assert.equal(sample((await next.media(id, 2)).bytes, 10, 0), -32124);
  } finally { await f.cleanup(); }
});

test("missing completed audio is reported, never advertised as playable", async () => {
  const f = await setup(); const id = randomUUID();
  try {
    await f.service.reserve(id); f.service.start(id); f.time(20); f.service.input(id, caller, 0); f.time(30); await f.service.stop(id);
    await unlink(join(f.directory, id, "audio.wav"));
    const record = await f.service.refresh(id); assert.equal(record.status, "error"); assert.match(record.error!, /bulunamadı/);
    await assert.rejects(f.service.media(id, 2));
  } finally { await f.cleanup(); }
});

test("delete removes only owned audio, preserves downloaded copies and persists a tombstone", async () => {
  const f = await setup(); const id = randomUUID();
  try {
    await f.service.reserve(id); f.service.start(id); f.time(20); f.service.input(id, caller, 0); f.time(30); await f.service.stop(id);
    const download = join(f.root, "download.wav"); await copyFile(join(f.directory, id, "audio.wav"), download);
    const deleted = await f.service.delete(id); assert.equal(deleted.status, "deleted");
    assert.deepEqual(await readdir(join(f.directory, id)), ["metadata.json"]); assert.ok((await readFile(download)).length > 44);
    const next = new LocalRecordingService({ directory: f.directory }); await next.initialize(); assert.equal(next.get(id)?.status, "deleted"); await next.shutdown();
    await assert.rejects(f.service.media(id, 2));
  } finally { await f.cleanup(); }
});

test("symlink audio is never played or deleted and the target remains untouched", async () => {
  const f = await setup(); const id = randomUUID();
  try {
    await f.service.reserve(id); f.service.start(id); f.time(20); f.service.input(id, caller, 0); f.time(30); await f.service.stop(id);
    const path = join(f.directory, id, "audio.wav"); const other = join(f.root, "private.txt"); await writeFile(other, "unrelated content");
    await unlink(path); await symlink(other, path);
    await assert.rejects(f.service.media(id, 2)); await assert.rejects(f.service.delete(id), /silinemedi/);
    assert.equal(await readFile(other, "utf8"), "unrelated content"); assert.notEqual(f.service.get(id)?.status, "deleted");
  } finally { await f.cleanup(); }
});

test("unsafe directory and traversal identifiers are rejected before creating audio", async () => {
  const f = await setup();
  try {
    await assert.rejects(f.service.reserve("../escape")); await assert.rejects(f.service.media("../escape", 2));
    const real = join(f.root, "actual"); await mkdir(real); await symlink(real, f.directory);
    await assert.rejects(f.service.reserve(randomUUID())); assert.deepEqual(await readdir(real), []);
  } finally { await f.cleanup(); }
});

test("MP3 encoding uses actual local FFmpeg, preserves stereo and leaves WAV fallback available", async () => {
  const f = await setup("/opt/homebrew/bin/ffmpeg"); const id = randomUUID();
  try {
    await f.service.reserve(id); f.service.start(id); f.time(200); f.service.input(id, Buffer.alloc(1600, 0x00).toString("base64"), 0);
    f.service.output(id, Buffer.alloc(1600, 0x80).toString("base64")); f.time(400);
    const record = await f.service.stop(id); assert.equal(record.format, "mp3");
    const media = await f.service.media(id, 2); assert.equal(media.contentType, "audio/mpeg"); assert.ok(media.bytes.length > 100);
    assert.equal((await f.service.media(id, 2, "wav")).contentType, "audio/wav");
    const probe = await promisify(execFile)("/opt/homebrew/bin/ffprobe", ["-v", "error", "-show_entries", "stream=channels,sample_rate", "-of", "json", join(f.directory, id, "audio.mp3")]);
    const audio = JSON.parse(probe.stdout).streams[0]; assert.equal(audio.channels, 2); assert.equal(audio.sample_rate, "16000");
    const decoded = await promisify(execFile)("/opt/homebrew/bin/ffmpeg", ["-v", "error", "-i", join(f.directory, id, "audio.mp3"), "-f", "s16le", "-acodec", "pcm_s16le", "-ac", "2", "-ar", "8000", "pipe:1"], { encoding: "buffer" });
    let leftEnergy = 0; let rightEnergy = 0;
    for (let offset = 0; offset + 4 <= decoded.stdout.length; offset += 4) { leftEnergy += Math.abs(decoded.stdout.readInt16LE(offset)); rightEnergy += Math.abs(decoded.stdout.readInt16LE(offset + 2)); }
    assert.ok(leftEnergy > 10000); assert.ok(rightEnergy > 10000);
  } finally { await f.cleanup(); }
});


test("WAV write failure leaves a truthful error and never touches a symlink target", async () => {
  const f = await setup(); const id = randomUUID();
  try {
    await f.service.reserve(id); f.service.start(id); f.time(20); f.service.input(id, caller, 0);
    const other = join(f.root, "unrelated.txt"); await writeFile(other, "keep");
    await symlink(other, join(f.directory, id, "audio.wav.tmp"));
    f.time(30); const record = await f.service.stop(id);
    assert.equal(record.status, "error"); assert.equal(record.partial, true);
    assert.equal(await readFile(other, "utf8"), "keep"); await assert.rejects(f.service.media(id, 2));
  } finally { await f.cleanup(); }
});

test("out-of-order and duplicate timestamps keep input at its original timeline position", async () => {
  const f = await setup(); const id = randomUUID();
  try {
    await f.service.reserve(id); f.service.start(id); f.time(20); f.service.input(id, caller, 0);
    f.time(60); f.service.input(id, davut, 40); f.time(70); f.service.input(id, caller, 20); f.service.input(id, caller, 20);
    f.time(80); await f.service.stop(id); const audio = await f.service.media(id, 2);
    assert.equal(sample(audio.bytes, 10, 0), -32124); assert.equal(sample(audio.bytes, 30, 0), -32124);
    assert.equal(sample(audio.bytes, 50, 0), 32124); assert.equal(audio.bytes.length, 44 + 60 * 8 * 4);
  } finally { await f.cleanup(); }
});

test("call identifiers cannot be rebound or shared across separate recording files", async () => {
  const f = await setup(); const id = randomUUID(); const second = randomUUID();
  try {
    await f.service.reserve(id); await f.service.reserve(second); f.service.bindCall(id, callSid);
    assert.throws(() => f.service.bindCall(id, `CA${"b".repeat(32)}`), /eşleştirilemedi/);
    assert.throws(() => f.service.bindCall(second, callSid), /eşleştirilemedi/);
    assert.equal(f.service.get(id)?.callSid, callSid); assert.equal(f.service.get(second)?.callSid, null);
  } finally { await f.cleanup(); }
});


test("concurrent delete and refresh requests retain one truthful deleted state", async () => {
  const f = await setup(); const id = randomUUID();
  try {
    await f.service.reserve(id); f.service.start(id); f.time(20); f.service.input(id, caller, 0); f.time(30); await f.service.stop(id);
    const [first, second, refreshed] = await Promise.all([f.service.delete(id), f.service.delete(id), f.service.refresh(id)]);
    assert.equal(first.status, "deleted"); assert.equal(second.status, "deleted"); assert.equal(refreshed.status, "deleted");
    assert.equal(f.service.get(id)?.status, "deleted");
  } finally { await f.cleanup(); }
});
