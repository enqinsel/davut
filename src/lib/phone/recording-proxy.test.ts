import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { recordingBridgeRequest, recordingMediaRoute, recordingRoute } from "./recording-proxy";
import type { PhoneRecording } from "./recording-types";
import { phoneSocketDirectory, phoneSocketPath } from "./socket-path";

const sessionId = "00000000-0000-4000-8000-000000000001";
const otherSession = "00000000-0000-4000-8000-000000000002";
const metadata: PhoneRecording = {
  sessionId, requested: true, consentConfirmed: true, callSid: `CA${"a".repeat(32)}`, recordingSid: `RE${"b".repeat(32)}`,
  status: "completed", stopped: false, channels: 2, durationSeconds: 74, pricePerMinuteUsd: 0.0025, estimatedCostUsd: 0.005,
  error: null, createdAt: 1, updatedAt: 2,
};
const jsonResult = (data: unknown, status = 200) => ({ status, contentType: "application/json", bytes: Buffer.from(JSON.stringify(data)) });
const audio = Buffer.from("SIMULATED_MP3_AUDIO");
const audioResult = { status: 200, contentType: "audio/mpeg", bytes: audio };
function request(path = "/api/phone/recordings", method = "GET", body?: unknown, headers?: HeadersInit) {
  return new Request(`http://127.0.0.1:3000${path}`, { method, headers: {
    host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "sec-fetch-site": "same-origin", "content-type": "application/json", ...headers,
  }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
const mediaPath = `/api/phone/recordings/media?sessionId=${sessionId}`;

test("recording endpoints reject non-local hosts, cross-site embeds and foreign referrers before private access", async () => {
  let calls = 0;
  const dependencies = { bridge: async () => { calls++; return audioResult; } };
  const rejectedHeaders: Record<string, string>[] = [
    { host: "attacker.example" }, { host: "127.0.0.1.attacker.example" },
    { origin: "https://attacker.example" }, { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" }, { referer: "http://localhost:3000/" },
    { referer: "https://attacker.example" }, { referer: "not-a-url" },
  ];
  for (const headers of rejectedHeaders) {
    assert.equal((await recordingMediaRoute(request(mediaPath, "GET", undefined, headers), dependencies)).status, 403);
    assert.equal((await recordingRoute(request("/api/phone/recordings", "GET", undefined, headers), dependencies)).status, 403);
  }
  assert.equal(calls, 0);
  const nativeAudioRequest = request(mediaPath);
  nativeAudioRequest.headers.delete("origin");
  nativeAudioRequest.headers.set("referer", "http://127.0.0.1:3000/");
  assert.equal((await recordingMediaRoute(nativeAudioRequest, dependencies)).status, 200);
});

test("recording queries reject arbitrary URLs, provider SIDs, duplicates and malformed session identifiers", async () => {
  let calls = 0;
  const dependencies = { bridge: async () => { calls++; return audioResult; } };
  for (const query of ["", "sessionId=not-a-uuid", `sessionId=${sessionId}&sessionId=${otherSession}`, `sessionId=${sessionId}&url=https://attacker.example`, `sessionId=${sessionId}&recordingSid=${metadata.recordingSid}`, `sessionId=${sessionId}&channels=1`, `sessionId=${sessionId}&download=0`, `sessionId=${sessionId}&format=../../private`, `sessionId=${sessionId}&format=mp3&format=wav`, `sessionId=${sessionId}&fileId=${otherSession}`]) {
    assert.equal((await recordingMediaRoute(request(`/api/phone/recordings/media?${query}`), dependencies)).status, 400);
  }
  assert.equal((await recordingRoute(request("/api/phone/recordings?recordingSid=anything"), dependencies)).status, 400);
  assert.equal(calls, 0);
});

test("local recording metadata retains safe identity and format fields without exposing a disk path or provider secrets", async () => {
  const local = { ...metadata, recordingSid: null, storage: "local", fileId: otherSession, format: "wav", partial: true, warning: "SIMULATED_PRIVATE_CONVERTER_OUTPUT", path: "/private/simulated-recording.wav" };
  const response = await recordingRoute(request(), { bridge: async () => jsonResult({ recordings: [local] }) });
  assert.equal(response.status, 200);
  const serialized = await response.text();
  assert.equal(serialized.includes("/private/"), false);
  assert.equal(serialized.includes("SIMULATED_PRIVATE_CONVERTER_OUTPUT"), false);
  const saved = JSON.parse(serialized).recordings[0];
  assert.equal(saved.storage, "local");
  assert.equal(saved.recordingSid, null);
  assert.equal(saved.fileId, otherSession);
  assert.equal(saved.format, "wav");
  assert.equal(saved.partial, true);
  assert.match(saved.warning, /FFmpeg.*WAV/);
  for (const invalid of [{ ...local, fileId: "../../other-file" }, { ...local, recordingSid: metadata.recordingSid }, { ...local, storage: "arbitrary" }, { ...local, format: "html" }]) {
    assert.equal((await recordingRoute(request(), { bridge: async () => jsonResult({ recordings: [invalid] }) })).status, 502);
  }
});

test("opening the recording folder requires an explicit local POST for a known session and accepts no filesystem argument", async () => {
  const seen: unknown[] = [];
  const dependencies = { bridge: async (_method: string, _path: string, body?: unknown) => { seen.push(body); return jsonResult({ recording: metadata }); } };
  for (const body of [
    { action: "open-folder", sessionId, path: "/private" },
    { action: "open-folder", sessionId, fileId: otherSession },
    { action: "open-folder", sessionId: "../../private" },
    { action: "open-folder", sessionId, confirmed: true },
  ]) assert.equal((await recordingRoute(request(undefined, "POST", body), dependencies)).status, 400);
  assert.equal(seen.length, 0);
  const action = { action: "open-folder", sessionId };
  assert.equal((await recordingRoute(request(undefined, "POST", action), dependencies)).status, 200);
  assert.deepEqual(seen, [action]);
});

test("recording list strips arbitrary upstream properties and private provider messages", async () => {
  const response = await recordingRoute(request(), { bridge: async () => jsonResult({
    recordings: [{ ...metadata, error: "SIMULATED_PRIVATE_PROVIDER_MESSAGE", url: "https://provider.invalid", token: "SIMULATED_SECRET" }], authToken: "SIMULATED_SECRET",
  }) });
  assert.equal(response.status, 200);
  const text = await response.text();
  for (const value of ["SIMULATED_SECRET", "SIMULATED_PRIVATE_PROVIDER_MESSAGE", "provider.invalid"]) assert.equal(text.includes(value), false);
  const publicValue = JSON.parse(text).recordings[0];
  assert.equal(publicValue.callSid, metadata.callSid);
  assert.equal(publicValue.recordingSid, metadata.recordingSid);
  assert.equal(publicValue.sessionId, sessionId);
  assert.match(response.headers.get("cache-control")!, /no-store/);
});

test("recording actions require explicit deletion confirmation and forward precisely once", async () => {
  const seen: unknown[] = [];
  const dependencies = { bridge: async (method: string, path: string, body?: unknown) => {
    seen.push({ method, path, body });
    return jsonResult({ recording: { ...metadata, status: "deleted" } });
  } };
  for (const body of [
    { action: "delete", sessionId }, { action: "delete", sessionId, confirmed: false },
    { action: "delete", sessionId, confirmed: true, url: "https://attacker.example" },
    { action: "refresh", sessionId, confirmed: true }, { action: "stop", sessionId, recordingSid: metadata.recordingSid },
  ]) assert.equal((await recordingRoute(request(undefined, "POST", body), dependencies)).status, 400);
  assert.equal(seen.length, 0);
  const action = { action: "delete", sessionId, confirmed: true };
  const response = await recordingRoute(request(undefined, "POST", action), dependencies);
  assert.equal(response.status, 200);
  assert.deepEqual(seen, [{ method: "POST", path: "/recordings", body: action }]);
  assert.equal((await response.json()).recording.status, "deleted");
});

test("failed or ambiguous recording mutations never retry, invent completion or reveal error details", async () => {
  let calls = 0;
  const body = { action: "delete", sessionId, confirmed: true };
  const failed = await recordingRoute(request(undefined, "POST", body), { bridge: async () => { calls++; throw new Error("SIMULATED_SECRET"); } });
  assert.equal(failed.status, 503);
  assert.equal(calls, 1);
  assert.equal((await failed.text()).includes("SIMULATED_SECRET"), false);
  assert.equal((await recordingRoute(request(undefined, "POST", body), { bridge: async () => jsonResult({ recording: metadata }) })).status, 409);
  assert.equal((await recordingRoute(request(undefined, "POST", { action: "refresh", sessionId }), {
    bridge: async () => jsonResult({ recording: { ...metadata, sessionId: otherSession } }),
  })).status, 502);
  assert.equal((await recordingRoute(request(), { bridge: async () => jsonResult({ recordings: [{ ...metadata, consentConfirmed: false }] }) })).status, 502);
});

test("MP3 playback and downloads carry only local media headers and support explicit stereo check", async () => {
  const seen: string[] = [];
  const bridge = async (_method: string, path: string) => { seen.push(path); return audioResult; };
  const play = await recordingMediaRoute(request(mediaPath), { bridge });
  assert.equal(play.status, 200);
  assert.deepEqual(Buffer.from(await play.arrayBuffer()), audio);
  assert.equal(play.headers.get("content-type"), "audio/mpeg");
  assert.equal(play.headers.get("content-length"), String(audio.length));
  assert.match(play.headers.get("content-disposition")!, /^inline;/);
  assert.equal(play.headers.get("referrer-policy"), "no-referrer");
  assert.equal(play.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.equal(play.headers.get("accept-ranges"), "bytes");
  assert.equal(play.headers.get("authorization"), null);
  assert.equal(play.headers.get("location"), null);
  assert.equal(play.headers.get("set-cookie"), null);
  const download = await recordingMediaRoute(request(`${mediaPath}&channels=2&download=1`), { bridge });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-disposition"), 'attachment; filename="davut-gorusme.mp3"');
  assert.deepEqual(seen, [`/recordings/media?sessionId=${sessionId}`, `/recordings/media?sessionId=${sessionId}&download=1&channels=2`]);
});

test("MP3 seek returns correct bounded, open and suffix ranges with truthful 206 and 416 responses", async () => {
  const dependencies = { bridge: async () => audioResult };
  for (const [range, start, end] of [["bytes=2-5", 2, 5], ["bytes=5-", 5, audio.length - 1], ["bytes=-4", audio.length - 4, audio.length - 1], ["bytes=0-999", 0, audio.length - 1]] as const) {
    const response = await recordingMediaRoute(request(mediaPath, "GET", undefined, { range }), dependencies);
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("content-range"), `bytes ${start}-${end}/${audio.length}`);
    assert.equal(response.headers.get("content-length"), String(end - start + 1));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), audio.subarray(start, end + 1));
  }
  for (const range of ["bytes=999-", "bytes=5-2", "bytes=0-1,3-4", "bytes=-0", "bytes=-", "items=0-3", "bytes=999999999999999999999-"]) {
    const response = await recordingMediaRoute(request(mediaPath, "GET", undefined, { range }), dependencies);
    assert.equal(response.status, 416);
    assert.equal(response.headers.get("content-range"), `bytes */${audio.length}`);
    assert.equal((await response.arrayBuffer()).byteLength, 0);
  }
});

test("local WAV playback, byte seeking and native downloads preserve the actual format and never pretend to be MP3", async () => {
  const wav = Buffer.from("RIFF_SIMULATED_STEREO_WAV");
  const paths: string[] = [];
  const bridge = async (_method: string, path: string) => { paths.push(path); return { status: 200, contentType: "audio/wav", bytes: wav }; };
  const play = await recordingMediaRoute(request(mediaPath), { bridge });
  assert.equal(play.status, 200);
  assert.equal(play.headers.get("content-type"), "audio/wav");
  assert.equal(play.headers.get("content-disposition"), 'inline; filename="davut-gorusme.wav"');
  const download = await recordingMediaRoute(request(`${mediaPath}&format=wav&download=1&channels=2`), { bridge });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-disposition"), 'attachment; filename="davut-gorusme.wav"');
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), wav);
  assert.equal(paths[1], `/recordings/media?sessionId=${sessionId}&download=1&channels=2&format=wav`);
  const seek = await recordingMediaRoute(request(`${mediaPath}&format=wav`, "GET", undefined, { range: "bytes=4-7" }), { bridge });
  assert.equal(seek.status, 206);
  assert.equal(seek.headers.get("content-range"), `bytes 4-7/${wav.length}`);
  assert.deepEqual(Buffer.from(await seek.arrayBuffer()), wav.subarray(4, 8));
  const wrongFormat = await recordingMediaRoute(request(`${mediaPath}&format=mp3&download=1`), { bridge });
  assert.equal(wrongFormat.status, 409);
  assert.match(wrongFormat.headers.get("content-type")!, /application\/json/);
  const missing = await recordingMediaRoute(request(mediaPath), { bridge: async () => jsonResult({}, 404) });
  assert.equal(missing.status, 404);
  assert.match((await missing.json()).error, /dosyası bulunamadı/);
});

test("HEAD download preflight performs the same authorization and format validation while returning no audio body", async () => {
  const head = await recordingMediaRoute(request(`${mediaPath}&format=mp3&download=1`, "HEAD"), { bridge: async () => audioResult });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(audio.length));
  assert.equal(head.headers.get("content-type"), "audio/mpeg");
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  const denied = await recordingMediaRoute(request(mediaPath, "HEAD", undefined, { origin: "https://foreign.invalid" }), { bridge: async () => { throw new Error("must not fetch"); } });
  assert.equal(denied.status, 403);
  assert.equal((await denied.arrayBuffer()).byteLength, 0);
  const missing = await recordingMediaRoute(request(mediaPath, "HEAD"), { bridge: async () => jsonResult({}, 404) });
  assert.equal(missing.status, 404);
  assert.equal((await missing.arrayBuffer()).byteLength, 0);
});

test("unknown, incomplete, failed and non-audio recordings never produce a playable success", async () => {
  for (const [status, expected] of [[404, 404], [409, 409], [500, 502], [302, 502], [202, 502]]) {
    const response = await recordingMediaRoute(request(mediaPath), { bridge: async () => jsonResult({ error: "SIMULATED_SECRET", url: "https://provider.invalid" }, status) });
    assert.equal(response.status, expected);
    assert.match(response.headers.get("content-type")!, /application\/json/);
    assert.equal((await response.text()).includes("SIMULATED_SECRET"), false);
  }
  for (const result of [jsonResult({ token: "SIMULATED_SECRET" }), { ...audioResult, bytes: Buffer.alloc(0) }, { ...audioResult, bytes: Buffer.alloc(8 * 1024 * 1024 + 1) }]) {
    assert.equal((await recordingMediaRoute(request(mediaPath), { bridge: async () => result })).status, 502);
  }
});

test("recordings traverse only the owner-protected Unix socket, including binary playback, cancellation and size bounds", async () => {
  const originalDirectory = process.cwd();
  const project = await mkdtemp(join(tmpdir(), "davut-recording-proxy-"));
  const received: { method: string | undefined; path: string | undefined; body: string; auth: string | undefined }[] = [];
  let mode = "normal";
  let clientClosed = false;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received.push({ method: req.method, path: req.url, body: Buffer.concat(chunks).toString("utf8"), auth: req.headers.authorization });
      if (mode === "wait") { req.socket.on("close", () => { clientClosed = true; }); res.writeHead(200, { "content-type": "audio/mpeg" }); res.write("partial"); return; }
      if (mode === "oversize") { res.writeHead(200, { "content-type": "audio/mpeg", "content-length": 9 * 1024 * 1024 }); res.end("tiny"); return; }
      if (req.url?.startsWith("/recordings/media?")) { res.writeHead(200, { "content-type": "audio/mpeg", "x-provider-secret": "SIMULATED_SECRET" }); res.end(audio); return; }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.method === "POST" ? { recording: { ...metadata, status: "deleted" } } : { recordings: [metadata] }));
    });
  });
  try {
    process.chdir(project);
    await mkdir(phoneSocketDirectory(), { mode: 0o700 });
    server.listen(phoneSocketPath());
    await once(server, "listening");
    await chmod(phoneSocketPath(), 0o600);
    assert.equal((await recordingRoute(request())).status, 200);
    const play = await recordingMediaRoute(request(mediaPath, "GET", undefined, { range: "bytes=0-2" }));
    assert.equal(play.status, 206);
    assert.deepEqual(Buffer.from(await play.arrayBuffer()), audio.subarray(0, 3));
    assert.equal(play.headers.get("x-provider-secret"), null);
    assert.equal((await recordingRoute(request(undefined, "POST", { action: "delete", sessionId, confirmed: true }))).status, 200);
    assert.equal(received.length, 3);
    assert.equal(received[2].method, "POST");
    assert.equal(JSON.parse(received[2].body).confirmed, true);
    assert.ok(received.every((entry) => !entry.auth));

    await chmod(phoneSocketPath(), 0o666);
    await assert.rejects(recordingBridgeRequest("GET", "/recordings"), /UNSAFE_LOCAL_SOCKET/);
    await chmod(phoneSocketPath(), 0o600);
    await chmod(phoneSocketDirectory(), 0o755);
    await assert.rejects(recordingBridgeRequest("GET", "/recordings"), /UNSAFE_LOCAL_SOCKET/);
    await chmod(phoneSocketDirectory(), 0o700);
    assert.equal(received.length, 3, "unsafe socket access is blocked before any HTTP request");

    mode = "oversize";
    assert.equal((await recordingMediaRoute(request(mediaPath))).status, 503);
    mode = "wait";
    const controller = new AbortController();
    const pending = recordingBridgeRequest("GET", `/recordings/media?sessionId=${sessionId}`, undefined, controller.signal);
    // Wait for this local simulated request; no external provider is reachable.
    while (received.length < 5) await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    await assert.rejects(pending, /REQUEST_ABORTED/);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(clientClosed, true);
    await assert.rejects(recordingBridgeRequest("GET", "/control"), /INVALID_RECORDING_PATH/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.chdir(originalDirectory);
    await rm(phoneSocketDirectory(project), { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  }
});
