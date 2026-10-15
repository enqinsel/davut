import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RecordingLibraryService } from "./recording-library";
import { PhoneRecordingService } from "./recording-service";
import { LocalRecordingService } from "./local-recording-service";
import { readPhoneConfig } from "./config";
import type { RecordingProvider } from "./recording-provider";

const callSid = `CA${"a".repeat(32)}`;
const recordingSid = `RE${"b".repeat(32)}`;
const accountSid = `AC${"c".repeat(32)}`;

test("new local audio never reaches Twilio recording APIs while legacy recordings remain explicitly accessible", async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "davut-recording-library-"));
  let clock = 0, providerReads = 0, providerDeletes = 0;
  const snapshot = { callSid, sid: recordingSid, accountSid, channels: 2, duration: "2", status: "completed" };
  const provider: RecordingProvider = {
    fetch: async () => { providerReads++; return snapshot; },
    list: async () => { providerReads++; return [snapshot]; },
    remove: async () => { providerDeletes++; return true; },
    stop: async () => { throw new Error("Legacy stop not expected"); },
    media: async () => { providerReads++; return { bytes: Buffer.from("synthetic legacy"), contentType: "audio/mpeg" }; },
  };
  const legacy = new PhoneRecordingService(readPhoneConfig({ TWILIO_ACCOUNT_SID: accountSid }), { provider });
  const oldId = randomUUID(); legacy.reserve(oldId); legacy.bindCall(oldId, callSid);
  const local = new LocalRecordingService({ directory, ffmpegPath: "/nonexistent/davut-ffmpeg", monotonicNow: () => clock });
  const library = new RecordingLibraryService(legacy, local);
  try {
    await local.initialize();
    assert.equal(library.list().length, 1); assert.equal(providerReads, 0);
    const id = randomUUID(); const initial = await library.reserve(id);
    assert.equal(initial.storage, "local"); assert.equal(initial.recordingSid, null);
    library.bindCall(id, `CA${"d".repeat(32)}`); library.start(id);
    clock = 20; library.input(id, Buffer.alloc(160, 0xff).toString("base64"), 0);
    clock = 40; library.output(id, Buffer.alloc(160, 0x80).toString("base64")); clock = 60;
    await library.stop(id);
    assert.equal((await library.media(id, 2, "wav")).contentType, "audio/wav");
    assert.equal(library.list().length, 2); assert.equal(providerReads, 0); assert.equal(providerDeletes, 0);
    await assert.rejects(library.callback(id, { AccountSid: accountSid, CallSid: callSid, RecordingSid: recordingSid, RecordingStatus: "completed" }));
    await assert.rejects(library.reserve(oldId));
    await library.delete(id);
    assert.equal(library.get(id)?.status, "deleted"); assert.equal(providerDeletes, 0);
    assert.equal(legacy.get(oldId)?.status, "requested", "legacy data is not silently altered or deleted");
    await library.refresh(oldId); assert.equal(providerReads, 1);
    assert.equal((await library.media(oldId, 2)).contentType, "audio/mpeg");
    await assert.rejects(library.openFolder(oldId));
    await library.delete(oldId); assert.equal(providerDeletes, 1);
  } finally { await library.shutdown(); await rm(directory, { recursive: true, force: true }); }
});

test("unavailable local storage rejects recording setup while keeping legacy recordings accessible", async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "davut-recording-unavailable-"));
  const brokenId = randomUUID();
  await mkdir(join(directory, brokenId));
  await writeFile(join(directory, brokenId, "metadata.json"), "invalid manifest");
  const local = new LocalRecordingService({ directory });
  const legacy = new PhoneRecordingService(readPhoneConfig({}));
  const oldId = randomUUID(); legacy.reserve(oldId);
  try {
    await assert.rejects(local.initialize());
    const library = new RecordingLibraryService(legacy, local, false);
    await assert.rejects(library.reserve(randomUUID()), /Yerel kayıt dizini/);
    assert.throws(() => library.list(), /Yerel kayıt dizini/);
    assert.equal(library.get(brokenId), null);
    assert.equal(library.get(oldId)?.sessionId, oldId);
    await assert.rejects(library.openFolder(brokenId), /Yerel kayıt dizini/);
    await assert.rejects(library.media(brokenId, 2), /bulunamadı/);
    await library.shutdown();
  } finally { await local.shutdown(); await rm(directory, { recursive: true, force: true }); }
});
