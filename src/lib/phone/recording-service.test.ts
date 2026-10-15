import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPhoneConfig } from "./config";
import { PhoneRecordingService } from "./recording-service";
import { createFileRecordingStore, createMemoryRecordingStore } from "./recording-store";
import { fetchRecordingMedia, RECORDING_MEDIA_LIMIT, verifyRecordingAbsent, type ProviderRecording, type RecordingProvider } from "./recording-provider";
import { RequestError } from "../server/http";

const accountSid = `AC${"a".repeat(32)}`;
const callSid = `CA${"b".repeat(32)}`;
const recordingSid = `RE${"c".repeat(32)}`;
const sessionId = "00000000-0000-4000-8000-000000000001";
const otherSession = "00000000-0000-4000-8000-000000000002";
const config = readPhoneConfig({ TWILIO_ACCOUNT_SID: accountSid, TWILIO_AUTH_TOKEN: "d".repeat(32), TWILIO_RECORDING_PRICE_PER_MINUTE_USD: "0.01" });
const record = (status = "completed"): ProviderRecording => ({ accountSid, callSid, sid: recordingSid, status, channels: 2, duration: status === "completed" ? "74" : null });
const params = (status = "completed") => ({ AccountSid: accountSid, CallSid: callSid, RecordingSid: recordingSid, RecordingStatus: status, RecordingChannels: "2", RecordingDuration: status === "completed" ? "74" : "" });

function setup(overrides: Partial<RecordingProvider> = {}, store = createMemoryRecordingStore()) {
  const calls = { fetch: 0, list: 0, stop: 0, remove: 0, media: 0 };
  const provider: RecordingProvider = {
    async fetch() { calls.fetch++; return record(); },
    async list() { calls.list++; return [record()]; },
    async stop() { calls.stop++; return record("stopped"); },
    async remove() { calls.remove++; return true; },
    async media() { calls.media++; return { bytes: new Uint8Array([73, 68, 51]), contentType: "audio/mpeg" }; },
    ...overrides,
  };
  const service = new PhoneRecordingService(config, { provider, store });
  return { service, calls, provider, store };
}

function bind(service: PhoneRecordingService) { service.reserve(sessionId); service.bindCall(sessionId, callSid); }

test("recording metadata reservation performs no Twilio request and is idempotent", () => {
  const { service, calls } = setup();
  const first = service.reserve(sessionId);
  assert.equal(first.status, "requested");
  assert.equal(first.consentConfirmed, true);
  assert.deepEqual(service.reserve(sessionId), first);
  assert.equal(service.list().length, 1);
  assert.deepEqual(calls, { fetch: 0, list: 0, stop: 0, remove: 0, media: 0 });
  first.status = "deleted";
  assert.equal(service.get(sessionId)?.status, "requested");
});

test("recording reservation fails before a call can be created if metadata cannot persist", () => {
  const { service } = setup({}, { read: () => [], write: () => { throw new Error("disk unavailable"); } });
  assert.throws(() => service.reserve(sessionId));
  assert.equal(service.get(sessionId), null);
});

test("call binding rejects replacement, duplicate call ownership and arbitrary ids", () => {
  const { service } = setup();
  bind(service);
  service.reserve(otherSession);
  assert.throws(() => service.bindCall(sessionId, `CA${"f".repeat(32)}`));
  assert.throws(() => service.bindCall(otherSession, callSid));
  assert.throws(() => service.reserve("../../other"));
});

test("only exact known account, call and recording callbacks can complete a session", async () => {
  const { service } = setup();
  bind(service);
  for (const invalid of [
    { ...params(), AccountSid: `AC${"f".repeat(32)}` },
    { ...params(), CallSid: `CA${"f".repeat(32)}` },
    { ...params(), RecordingSid: "invalid" },
    { ...params(), RecordingStatus: "success" },
  ]) await assert.rejects(service.callback(sessionId, invalid));
  assert.equal(service.get(sessionId)?.recordingSid, null);
  await service.callback(sessionId, params());
  const state = service.get(sessionId)!;
  assert.equal(state.status, "completed");
  assert.equal(state.channels, 2);
  assert.equal(state.durationSeconds, 74);
  assert.equal(state.estimatedCostUsd, 0.02);
  await assert.rejects(service.callback(sessionId, { ...params(), RecordingSid: `RE${"f".repeat(32)}` }));
});

test("callback before REST call binding is rejected; later refresh recovers exact call", async () => {
  const { service, calls } = setup();
  service.reserve(sessionId);
  await assert.rejects(service.callback(sessionId, params()), (error: unknown) => error instanceof RequestError && error.status === 409);
  service.bindCall(sessionId, callSid);
  assert.equal((await service.refresh(sessionId)).status, "completed");
  assert.equal(calls.list, 1);
});

test("late callbacks and provider responses cannot regress completion or revive stopped recordings", async () => {
  const { service } = setup({ fetch: async () => ({ ...record("in-progress"), channels: 1, duration: "1" }) });
  bind(service);
  await service.callback(sessionId, params("in-progress"));
  service.markEnded(sessionId, true);
  await service.callback(sessionId, params("in-progress"));
  assert.equal(service.get(sessionId)?.status, "processing");
  await service.callback(sessionId, params());
  const completed = service.get(sessionId);
  await service.refresh(sessionId);
  assert.deepEqual(service.get(sessionId), completed);
  await service.callback(sessionId, { ...params("in-progress"), RecordingChannels: "1", RecordingDuration: "1" });
  assert.deepEqual(service.get(sessionId), completed);
});

test("unanswered call has no fabricated audio; processing is retained until completion callback", async () => {
  const { service } = setup();
  bind(service);
  service.markEnded(sessionId, false);
  assert.equal(service.get(sessionId)?.status, "absent");
  await assert.rejects(service.media(sessionId, 1));
});

test("restart recovery fetches only exact saved Call SID and leaves unrelated results unbound", async () => {
  const store = createMemoryRecordingStore();
  const first = setup({}, store);
  bind(first.service);
  const restarted = setup({ list: async (sid) => { assert.equal(sid, callSid); return [record()]; } }, store);
  assert.equal((await restarted.service.refresh(sessionId)).recordingSid, recordingSid);
  const bad = setup({ fetch: async () => ({ ...record(), callSid: `CA${"f".repeat(32)}` }) }, store);
  await assert.rejects(bad.service.refresh(sessionId), (error: unknown) => error instanceof RequestError && error.status === 403);
});

test("ambiguous provider recordings cannot be selected or deleted automatically", async () => {
  const { service, calls } = setup({ list: async () => [record(), { ...record(), sid: `RE${"f".repeat(32)}` }] });
  bind(service);
  service.markEnded(sessionId, true);
  await assert.rejects(service.delete(sessionId), (error: unknown) => error instanceof RequestError && error.code === "RECORDING_AMBIGUOUS");
  assert.equal(calls.remove, 0);
  assert.equal(service.get(sessionId)?.recordingSid, null);
});

test("concurrent stop requests invoke Twilio only once with the exact registered call", async () => {
  let stopped = 0;
  const { service } = setup({ stop: async (sid, recording) => {
    stopped++; assert.equal(sid, callSid); assert.equal(recording, null);
    await Promise.resolve();
    return { ...record("stopped"), sid: "Twilio.CURRENT" };
  } });
  bind(service);
  await Promise.all([service.stop(sessionId), service.stop(sessionId)]);
  assert.equal(stopped, 1);
  assert.equal(service.get(sessionId)?.stopped, true);
  assert.equal(service.get(sessionId)?.status, "processing");
  assert.equal(service.get(sessionId)?.recordingSid, null);
});

test("failed stop is explicit and never claims recording is stopped", async () => {
  const { service } = setup({ stop: async () => { throw new Error("sensitive provider response"); } });
  bind(service);
  await assert.rejects(service.stop(sessionId), (error: unknown) => error instanceof RequestError && !error.message.includes("sensitive"));
  assert.equal(service.get(sessionId)?.stopped, false);
  assert.match(service.get(sessionId)?.error ?? "", /durduğu doğrulanamadı/);
});

test("delete stops live recording, deletes exact provider SID once, and keeps a durable tombstone", async () => {
  const actions: string[] = [];
  const { service, store, provider } = setup({
    stop: async (sid) => { assert.equal(sid, callSid); actions.push("stop"); return record("stopped"); },
    remove: async (sid) => { assert.equal(sid, recordingSid); actions.push("delete"); return true; },
  });
  bind(service);
  await Promise.all([service.delete(sessionId), service.delete(sessionId)]);
  assert.deepEqual(actions, ["stop", "delete"]);
  await service.callback(sessionId, params());
  assert.equal(service.get(sessionId)?.status, "deleted");
  const restarted = new PhoneRecordingService(config, { provider, store });
  assert.equal((await restarted.refresh(sessionId)).status, "deleted");
  await assert.rejects(restarted.media(sessionId, 1));
});

test("delete failure retains provider reference and does not show fake success", async () => {
  const { service } = setup({ remove: async () => false });
  bind(service);
  await service.callback(sessionId, params());
  await assert.rejects(service.delete(sessionId));
  assert.equal(service.get(sessionId)?.status, "completed");
  assert.equal(service.get(sessionId)?.recordingSid, recordingSid);
  assert.match(service.get(sessionId)?.error ?? "", /silinemedi/);
});

test("missing recording metadata is not interpreted as successful deletion", async () => {
  const { service, calls } = setup({ list: async () => [] });
  bind(service);
  service.markEnded(sessionId, true);
  await assert.rejects(service.delete(sessionId), (error: unknown) => error instanceof RequestError && error.status === 409);
  assert.equal(calls.remove, 0);
  assert.equal(service.get(sessionId)?.status, "processing");
});

test("media is requested only for a completed registered recording and correct channels", async () => {
  const { service, calls } = setup({ media: async (sid, channels) => {
    assert.equal(sid, recordingSid); assert.equal(channels, 2);
    return { bytes: new Uint8Array([73, 68, 51]), contentType: "audio/mpeg" };
  } });
  bind(service);
  await assert.rejects(service.media(sessionId, 1));
  assert.equal(calls.media, 0);
  await service.callback(sessionId, params());
  const audio = await service.media(sessionId, 2);
  assert.equal(audio.contentType, "audio/mpeg");
});

test("private atomic registry survives restart, strips extra fields and contains no session content", () => {
  const directory = mkdtempSync(join(tmpdir(), "davut-recording-store-test-"));
  try {
    const store = createFileRecordingStore(directory);
    const { service } = setup({}, store);
    bind(service);
    const row = service.get(sessionId)!;
    store.write([{ ...row, ignoredSecret: "must-not-persist" } as typeof row]);
    const path = join(directory, ".davut", "recordings.json");
    assert.equal(statSync(join(directory, ".davut")).mode & 0o777, 0o700);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(readFileSync(path, "utf8").includes("must-not-persist"), false);
    assert.equal(createFileRecordingStore(directory).read()[0].callSid, callSid);
    writeFileSync(path, "not json", { mode: 0o600 });
    assert.throws(() => createFileRecordingStore(directory).read(), RequestError);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("private registry rejects symlink targets", () => {
  const directory = mkdtempSync(join(tmpdir(), "davut-recording-symlink-test-"));
  const target = mkdtempSync(join(tmpdir(), "davut-recording-symlink-target-"));
  try {
    symlinkSync(target, join(directory, ".davut"));
    assert.throws(() => createFileRecordingStore(directory).read(), RequestError);
  } finally {
    rmSync(directory, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
});

test("MP3 uses server Basic Auth and fixed URL without silently substituting mono for dual", async () => {
  const requests: { url: string; authorization: string | null }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    requests.push({ url, authorization: new Headers(init?.headers).get("Authorization") });
    assert.equal(init?.redirect, "manual");
    return url.endsWith("=2") ? new Response(null, { status: 400 }) : new Response("ID3", { headers: { "content-type": "audio/mpeg" } });
  };
  await assert.rejects(fetchRecordingMedia(config, recordingSid, 2, fetcher), (error: unknown) => error instanceof RequestError && error.code === "RECORDING_DUAL_UNAVAILABLE");
  assert.equal(requests.length, 1);
  const result = await fetchRecordingMedia(config, recordingSid, 1, fetcher);
  assert.equal(result.bytes.byteLength, 3);
  assert.equal(requests.length, 2);
  assert.ok(requests.every((r) => r.url.startsWith("https://api.twilio.com/2010-04-01/Accounts/") && r.authorization?.startsWith("Basic ")));
  assert.equal(JSON.stringify(result).includes(config.authToken), false);
});

test("MP3 redirect never forwards credentials to CDN and rejects arbitrary origins", async () => {
  let count = 0;
  let signal: AbortSignal | null | undefined;
  const fetcher: typeof fetch = async (_input, init) => {
    count++;
    if (count === 1) {
      signal = init?.signal;
      return new Response(null, { status: 302, headers: { location: "https://media.twiliocdn.com/signed-audio" } });
    }
    assert.equal(init?.signal, signal, "redirects share the original timeout budget");
    assert.equal(new Headers(init?.headers).has("Authorization"), false);
    return new Response("ID3", { headers: { "content-type": "audio/mpeg" } });
  };
  await fetchRecordingMedia(config, recordingSid, 1, fetcher);
  assert.equal(count, 2);
  for (const location of ["http://media.twiliocdn.com/file", "https://attacker.invalid/file", "https://api.twilio.com/other", "http://127.0.0.1/private"]) {
    let attempts = 0;
    await assert.rejects(fetchRecordingMedia(config, recordingSid, 1, async () => {
      attempts++;
      return new Response(null, { status: 302, headers: { location } });
    }));
    assert.equal(attempts, 1);
  }
});

test("successful provider deletion survives a registry write failure and later retries persistence only", async () => {
  const durable = createMemoryRecordingStore();
  let failWrite = false;
  const store = { read: () => durable.read(), write: (records: ReturnType<typeof durable.read>) => {
    if (failWrite && records.some((row) => row.status === "deleted")) throw new Error("sensitive filesystem detail");
    durable.write(records);
  } };
  const { service, calls } = setup({}, store);
  bind(service);
  await service.callback(sessionId, params());
  failWrite = true;
  await assert.rejects(service.delete(sessionId), (error: unknown) => error instanceof RequestError && error.code === "RECORDING_STORE_UNAVAILABLE" && !error.message.includes("sensitive"));
  assert.equal(calls.remove, 1);
  assert.equal(service.get(sessionId)?.status, "deleted");
  assert.equal(durable.read()[0].status, "completed");
  failWrite = false;
  assert.equal((await service.delete(sessionId)).status, "deleted");
  assert.equal(durable.read()[0].status, "deleted");
  assert.equal(calls.remove, 1);
});

test("restart can recover a confirmed absent known recording without repeating deletion", async () => {
  const store = createMemoryRecordingStore();
  const original = setup({}, store);
  bind(original.service);
  await original.service.callback(sessionId, params());
  const restarted = setup({
    fetch: async () => { throw { status: 404, code: 20404 }; },
    verifyAbsent: async (call, sid) => { assert.equal(call, callSid); assert.equal(sid, recordingSid); return true; },
  }, store);
  assert.equal((await restarted.service.refresh(sessionId)).status, "deleted");
  assert.equal(store.read()[0].status, "deleted");
  assert.equal(restarted.calls.remove, 0);
});

test("unknown or credential-related 404s never become deletion success", async () => {
  for (const error of [{ status: 404, code: 20003 }, { status: 401, code: 20003 }, { status: 404, code: 20404 }]) {
    let verificationCalls = 0;
    const { service } = setup({
      fetch: async () => { throw error; },
      verifyAbsent: async () => { verificationCalls++; return false; },
    });
    bind(service);
    await service.callback(sessionId, params());
    await assert.rejects(service.delete(sessionId));
    assert.equal(service.get(sessionId)?.status, "completed");
    assert.equal(verificationCalls, error.code === 20404 ? 1 : 0);
  }
});

test("missing-recording verification authenticates exact call/account before accepting resource 404", async () => {
  let recordingReads = 0;
  const missing = async (): Promise<ProviderRecording> => { recordingReads++; throw { status: 404, code: 20404 }; };
  assert.equal(await verifyRecordingAbsent(accountSid, callSid, recordingSid, {
    call: async () => ({ accountSid: `AC${"f".repeat(32)}`, sid: callSid }), recording: missing,
  }), false);
  assert.equal(recordingReads, 0);
  await assert.rejects(verifyRecordingAbsent(accountSid, callSid, recordingSid, {
    call: async () => { throw { status: 401, code: 20003 }; }, recording: missing,
  }));
  assert.equal(recordingReads, 0);
  assert.equal(await verifyRecordingAbsent(accountSid, callSid, recordingSid, {
    call: async () => ({ accountSid, sid: callSid }), recording: missing,
  }), true);
  assert.equal(recordingReads, 1);
});

test("registry rejects duplicate call/recording identifiers and completed rows missing bindings", async () => {
  const directory = mkdtempSync(join(tmpdir(), "davut-recording-invalid-store-test-"));
  try {
    const store = createFileRecordingStore(directory);
    const { service } = setup({}, store);
    bind(service);
    await service.callback(sessionId, params());
    const row = service.get(sessionId)!;
    const malformed = [
      [row, { ...row, sessionId: otherSession, recordingSid: `RE${"f".repeat(32)}` }],
      [row, { ...row, sessionId: otherSession, callSid: `CA${"f".repeat(32)}` }],
      [{ ...row, callSid: null }],
      [{ ...row, recordingSid: null }],
    ];
    for (const recordings of malformed) {
      writeFileSync(join(directory, ".davut", "recordings.json"), JSON.stringify({ version: 1, recordings }));
      assert.throws(() => createFileRecordingStore(directory).read(), RequestError);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("MP3 enforces actual streamed size, media type and sanitized provider errors", async () => {
  const responses = [
    () => new Response("secret-error", { status: 401 }),
    () => new Response("<html>private</html>", { headers: { "content-type": "text/html" } }),
    () => new Response(new Uint8Array(RECORDING_MEDIA_LIMIT + 1), { headers: { "content-type": "audio/mpeg" } }),
  ];
  for (const response of responses) {
    await assert.rejects(fetchRecordingMedia(config, recordingSid, 1, async () => response()), (error: unknown) =>
      error instanceof RequestError && error.status === 502 && !error.message.includes("secret"));
  }
});
