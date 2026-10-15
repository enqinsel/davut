import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { chmod, lstat, rm } from "node:fs/promises";
import twilio from "twilio";
import WebSocket from "ws";
import { createPhoneServers, preparePhoneSocket } from "./http-server";
import { phoneSocketDirectory } from "./socket-path";
import { readPhoneConfig } from "./config";
import { createInitialState } from "../live/protocol";
import type { PhoneStartRequest } from "./types";
import type { RecordingServiceBoundary } from "./recording-library";
import type { PhoneRecording } from "./recording-types";
import { RequestError } from "../server/http";

const id = "10000000-0000-4000-8000-000000000001";
const config = readPhoneConfig({ OPENAI_API_KEY: "unit-only", TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`, TWILIO_AUTH_TOKEN: "b".repeat(32), TWILIO_PHONE_NUMBER: "+12025550123", TWILIO_ALLOWED_NUMBERS: "+905321234567", PUBLIC_MEDIA_BASE_URL: "https://unit.ngrok.app" });

test("public media listener never exposes call controls; signed callbacks and upgrades work", async () => {
  let calls = 0;
  let callbacks = 0;
  let attachments = 0;
  const servers = createPhoneServers(config, {
    getSnapshot: () => null,
    getDiagnostics: () => ({ enabled: false, report: null }),
    start: async () => { calls++; return createInitialState(); },
    stop: async () => {}, archive: () => {}, command: () => {}, shutdown: async () => {},
    statusWebhook: (sessionId, params) => { assert.equal(sessionId, id); assert.equal(params.CallStatus, "completed"); callbacks++; },
    hasSession: (sessionId) => sessionId === id,
    attachMedia: (_, ws) => { attachments++; ws.send(JSON.stringify({ verified: true })); },
  });
  servers.media.listen(0, "127.0.0.1");
  await once(servers.media, "listening");
  const address = servers.media.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    for (const path of ["/control", "/diagnostics", "/api/phone", "/api/config", "/"]) assert.equal((await fetch(`${base}${path}`, { method: "POST", body: "{}" })).status, 404);
    assert.equal((await fetch(`${base}/diagnostics`)).status, 404);
    const params = { AccountSid: config.accountSid, CallSid: `CA${"c".repeat(32)}`, CallStatus: "completed" };
    const path = `/twilio/status/${id}`;
    const options = { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params) };
    assert.equal((await fetch(base + path, options)).status, 403);
    const signature = twilio.getExpectedTwilioSignature(config.authToken, config.publicBaseUrl + path, params);
    assert.equal((await fetch(base + path, { ...options, headers: { ...options.headers, "x-twilio-signature": signature, "x-forwarded-host": "untrusted.example" } })).status, 204);
    assert.equal(callbacks, 1);
    assert.equal(calls, 0);

    const mediaPath = `/twilio/media/${id}`;
    const signatureWs = twilio.getExpectedTwilioSignature(config.authToken, config.publicBaseUrl + mediaPath, {});
    const ws = new WebSocket(base.replace("http:", "ws:") + mediaPath, { headers: { "X-Twilio-Signature": signatureWs } });
    const received = await once(ws, "message");
    assert.deepEqual(JSON.parse(String(received[0])), { verified: true });
    ws.close(); await once(ws, "close");
    assert.equal(attachments, 1);
    const denied = await new Promise<number>((resolve, reject) => {
      const socket = new WebSocket(base.replace("http:", "ws:") + mediaPath);
      socket.on("unexpected-response", (_, response) => { response.resume(); socket.terminate(); resolve(response.statusCode!); });
      socket.on("error", () => {});
      socket.on("open", () => { socket.close(); reject(new Error("Unsigned WebSocket was accepted")); });
    });
    assert.equal(denied, 403);
    assert.equal(attachments, 1);
  } finally {
    servers.websocket.clients.forEach((ws) => ws.terminate()); servers.websocket.close();
    servers.media.closeAllConnections();
    await new Promise<void>((resolve) => servers.media.close(() => resolve()));
  }
});

test("private control socket permissions isolate phone start and validate explicit confirmation", async () => {
  const project = `unit-test-phone-${process.pid}-${Date.now()}`;
  const socketPath = await preparePhoneSocket(project);
  let calls = 0;
  const servers = createPhoneServers(config, {
    getSnapshot: () => null,
    getDiagnostics: () => ({ enabled: false, report: null }),
    start: async (settings: PhoneStartRequest) => { assert.equal(settings.confirmed, true); calls++; return createInitialState(); },
    stop: async () => {}, archive: () => {}, command: () => {}, shutdown: async () => {},
    statusWebhook: () => {}, hasSession: () => false, attachMedia: () => {},
  });
  servers.control.listen(socketPath); await once(servers.control, "listening"); await chmod(socketPath, 0o600);
  const send = (body: unknown) => new Promise<number>((resolve, reject) => {
    const req = request({ socketPath, path: "/control", method: "POST", headers: { "content-type": "application/json" } }, (response) => { response.resume(); response.on("end", () => resolve(response.statusCode!)); });
    req.on("error", reject); req.end(JSON.stringify(body));
  });
  try {
    assert.equal((await lstat(phoneSocketDirectory(project))).mode & 0o077, 0);
    assert.equal((await lstat(socketPath)).mode & 0o777, 0o600);
    const diagnostic = await new Promise<unknown>((resolve, reject) => {
      const req = request({ socketPath, path: "/diagnostics", method: "GET" }, (response) => {
        let data = "";
        response.on("data", (chunk) => { data += chunk; });
        response.on("end", () => resolve(JSON.parse(data)));
      });
      req.on("error", reject); req.end();
    });
    assert.deepEqual(diagnostic, { enabled: false, report: null });
    const payload = { action: "start", requestId: id, confirmed: false, name: "Engin", phone: "+905321234567", mission: "Türkçe selamla.", voice: "cedar", limitMinutes: 2 };
    assert.equal(await send(payload), 400);
    assert.equal(calls, 0);
    assert.equal(await send({ ...payload, confirmed: true }), 200);
    assert.equal(calls, 1);
    await assert.rejects(preparePhoneSocket(project), /zaten çalışıyor/);
  } finally {
    servers.control.closeAllConnections();
    await new Promise<void>((resolve) => servers.control.close(() => resolve()));
    servers.websocket.close();
    await rm(phoneSocketDirectory(project), { recursive: true, force: true });
  }
});

test("recording files and folder controls stay private, validate actions and preserve local WAV format", async () => {
  const project = `unit-test-recording-routes-${process.pid}-${Date.now()}`;
  const socketPath = await preparePhoneSocket(project);
  const recording: PhoneRecording = {
    sessionId: id, requested: true, consentConfirmed: true, callSid: `CA${"c".repeat(32)}`, recordingSid: null,
    status: "completed", stopped: false, channels: 2, durationSeconds: 3, pricePerMinuteUsd: 0, estimatedCostUsd: 0,
    error: null, createdAt: 1, updatedAt: 2, storage: "local", fileId: id, format: "wav", partial: false, warning: null,
  };
  const seen: string[] = [];
  const wav = Buffer.from("RIFF_SIMULATED_WAV");
  const recordings: RecordingServiceBoundary = {
    reserve: () => recording, get: (sessionId) => sessionId === id ? recording : null, bindCall: () => {}, markEnded: () => {}, list: () => [recording],
    callback: async () => { seen.push("callback"); },
    refresh: async () => recording, stop: async () => { seen.push("stop"); return recording; },
    delete: async () => { seen.push("delete"); return { ...recording, status: "deleted" }; },
    openFolder: async (sessionId) => { if (sessionId !== id) throw new RequestError(404, "RECORDING_NOT_FOUND", "Kayıt bulunamadı."); seen.push("open-folder"); },
    media: async (sessionId, channels, format) => {
      assert.equal(sessionId, id);
      if (format === "mp3") throw new RequestError(409, "RECORDING_FORMAT_UNAVAILABLE", "MP3 dosyası bulunmuyor.");
      seen.push(`media:${channels}:${format}`);
      return { bytes: wav, contentType: "audio/wav" };
    },
  };
  const servers = createPhoneServers(config, {
    getSnapshot: () => null, getDiagnostics: () => ({ enabled: false, report: null }),
    start: async () => createInitialState(), stop: async () => {}, archive: () => {}, command: () => {}, shutdown: async () => {},
    statusWebhook: () => {}, hasSession: () => false, attachMedia: () => {},
  }, { recordings });
  servers.control.listen(socketPath); await once(servers.control, "listening"); await chmod(socketPath, 0o600);
  servers.media.listen(0, "127.0.0.1"); await once(servers.media, "listening");
  const address = servers.media.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const local = (path: string, body?: unknown) => new Promise<{ status: number; type?: string; data: Buffer }>((resolve, reject) => {
    const req = request({ socketPath, path, method: body ? "POST" : "GET", headers: { "content-type": "application/json" } }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (part: Buffer) => parts.push(part));
      res.on("end", () => resolve({ status: res.statusCode!, type: res.headers["content-type"], data: Buffer.concat(parts) }));
    });
    req.on("error", reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  try {
    for (const path of ["/recordings", `/recordings/media?sessionId=${id}&format=wav`, "/api/phone/recordings"]) {
      assert.equal((await fetch(base + path)).status, 404);
      assert.equal((await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "open-folder", sessionId: id }) })).status, 404);
    }
    const listing = await local("/recordings");
    assert.equal(listing.status, 200);
    assert.equal(JSON.parse(listing.data.toString()).recordings[0].fileId, id);
    const audio = await local(`/recordings/media?sessionId=${id}&channels=2&format=wav&download=1`);
    assert.equal(audio.status, 200); assert.equal(audio.type, "audio/wav"); assert.deepEqual(audio.data, wav);
    assert.equal((await local(`/recordings/media?sessionId=${id}&format=mp3`)).status, 409);
    for (const query of ["&format=../../secret", "&format=wav&format=mp3", "&path=/private", "&fileId=other"]) {
      assert.equal((await local(`/recordings/media?sessionId=${id}${query}`)).status, 400);
    }
    for (const body of [
      { action: "open-folder", sessionId: id, path: "/private" }, { action: "open-folder", sessionId: id, confirmed: true },
      { action: "delete", sessionId: id }, { action: "delete", sessionId: id, confirmed: false },
    ]) assert.equal((await local("/recordings", body)).status, 400);
    assert.deepEqual(seen, ["media:2:wav"]);
    assert.equal((await local("/recordings", { action: "open-folder", sessionId: id })).status, 200);
    assert.equal((await local("/recordings", { action: "open-folder", sessionId: "10000000-0000-4000-8000-000000000002" })).status, 404);
    assert.equal((await local("/recordings", { action: "delete", sessionId: id, confirmed: true })).status, 200);
    assert.deepEqual(seen, ["media:2:wav", "open-folder", "delete"]);

    const path = `/twilio/recording/${id}`;
    const params = { AccountSid: config.accountSid, CallSid: recording.callSid!, RecordingSid: `RE${"d".repeat(32)}`, RecordingStatus: "completed" };
    const options = { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params) };
    assert.equal((await fetch(base + path, options)).status, 403);
    const signature = twilio.getExpectedTwilioSignature(config.authToken, config.publicBaseUrl + path, params);
    assert.equal((await fetch(base + path, { ...options, headers: { ...options.headers, "x-twilio-signature": signature } })).status, 204);
    assert.equal(seen.filter((action) => action === "callback").length, 1);
  } finally {
    servers.control.closeAllConnections(); servers.media.closeAllConnections(); servers.websocket.close();
    await Promise.all([new Promise<void>((resolve) => servers.control.close(() => resolve())), new Promise<void>((resolve) => servers.media.close(() => resolve()))]);
    await rm(phoneSocketDirectory(project), { recursive: true, force: true });
  }
});
