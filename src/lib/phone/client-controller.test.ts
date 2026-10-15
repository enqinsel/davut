import assert from "node:assert/strict";
import test from "node:test";
import { PhoneClientController } from "./client-controller";
import { createInitialState } from "../live/protocol";
import type { PhoneAction, PhoneConfiguration, PhoneStartRequest, PhoneView } from "./types";

const config: PhoneConfiguration = { ready: true, bridgeAvailable: true, missing: [], allowedNumbers: ["+905321234567"], fromNumber: "+12025550123", limitMinutes: 2, twilioVoicePricePerMinuteUsd: null, twilioMediaPricePerMinuteUsd: null, openAiPricePerMinuteUsd: 0.05 };
const start: PhoneStartRequest = { name: "Deniz", phone: "+905321234567", mission: "Türkçe sohbet et.", limitMinutes: 2, voice: "cedar", requestId: "request", confirmed: true };
const session = { ...createInitialState(), localSessionId: "phone_session", sessionType: "phone" as const, status: "live" as const, participantName: "Deniz" };
function response(view: PhoneView) { return Response.json(view); }

test("phone client starts once despite duplicate click and never requests microphone", async (t) => {
  const actions: PhoneAction[] = [];
  let resolveStart!: (response: Response) => void;
  const client = new PhoneClientController(async (_url, init) => {
    if (init?.method === "GET") return response({ config, session: null });
    actions.push(JSON.parse(String(init?.body)));
    return new Promise((resolve) => { resolveStart = resolve; });
  });
  t.after(() => client.dispose());
  await client.refresh();
  const first = client.start(start);
  await assert.rejects(client.start(start), /devam eden/);
  assert.equal(actions.length, 1);
  assert.deepEqual(actions[0], { action: "start", ...start });
  resolveStart(response({ config, session }));
  await first;
  assert.equal(client.getSnapshot().session?.sessionType, "phone");
  await assert.rejects(client.start(start), /mevcut telefon/);
});

test("failed synchronization retains active state and recovers through GET", async (t) => {
  let fail = false;
  const client = new PhoneClientController(async () => { if (fail) throw new Error("offline"); return response({ config, session }); });
  t.after(() => client.dispose());
  await client.refresh(); fail = true;
  await client.refresh();
  assert.equal(client.getSnapshot().session?.status, "live");
  assert.match(client.getSnapshot().error, /bittiğini varsaymayın/);
  fail = false; await client.refresh();
  assert.equal(client.getSnapshot().error, "");
});

test("unconfirmed start never automatically repeats POST", async (t) => {
  let posts = 0;
  let serverSession: PhoneView["session"] = null;
  const client = new PhoneClientController(async (_url, init) => {
    if (init?.method === "POST") { posts++; serverSession = session; throw new Error("offline"); }
    return response({ config, session: serverSession });
  });
  t.after(() => client.dispose());
  await client.refresh();
  await assert.rejects(client.start(start));
  assert.equal(client.getSnapshot().startUncertain, true);
  await assert.rejects(client.start(start), /mevcut telefon/);
  await client.refresh();
  assert.equal(posts, 1);
  assert.equal(client.getSnapshot().session?.localSessionId, "phone_session");
});

test("a pre-action poll cannot overwrite a newer start response", async (t) => {
  let reads = 0;
  let resolvePoll!: (response: Response) => void;
  const client = new PhoneClientController(async (_url, init) => {
    if (init?.method === "POST") return response({ config, session });
    if (reads++ === 0) return response({ config, session: null });
    return new Promise((resolve) => { resolvePoll = resolve; });
  });
  t.after(() => client.dispose());
  await client.refresh();
  const stale = client.refresh();
  await client.start(start);
  resolvePoll(response({ config, session: null }));
  await stale;
  assert.equal(client.getSnapshot().session?.status, "live");
});

test("a missing or restarted bridge cannot clear uncertainty after a lost start response", async (t) => {
  let available = false;
  const client = new PhoneClientController(async (_url, init) => {
    if (init?.method === "POST") throw new Error("offline");
    return response({ config: { ...config, bridgeAvailable: available, ready: available }, session: null });
  });
  t.after(() => client.dispose());
  await client.refresh(); await assert.rejects(client.start(start));
  await client.refresh();
  assert.equal(client.getSnapshot().startUncertain, true);
  available = true; await client.refresh();
  assert.equal(client.getSnapshot().startUncertain, true);
  await assert.rejects(client.start(start));
});

test("a definite validation rejection permits corrected input without an uncertain call", async (t) => {
  let posts = 0;
  const client = new PhoneClientController(async (_url, init) => {
    if (init?.method === "POST") { posts++; return Response.json({ error: "İzinli test numarası gerekiyor." }, { status: 403 }); }
    return response({ config, session: null });
  });
  t.after(() => client.dispose());
  await client.refresh(); await assert.rejects(client.start(start), /İzinli/);
  assert.equal(client.getSnapshot().startUncertain, false);
  await assert.rejects(client.start(start), /İzinli/);
  assert.equal(posts, 2);
});

test("archive acknowledgement failure retains terminal snapshot; explicit retry clears it", async (t) => {
  const ended = { ...session, status: "ended" as const, endedAt: 5 };
  let fail = true;
  const actions: PhoneAction[] = [];
  const client = new PhoneClientController(async (_url, init) => {
    if (init?.method === "GET") return response({ config, session: ended });
    actions.push(JSON.parse(String(init?.body)));
    if (fail) throw new Error("offline");
    return response({ config, session: null });
  });
  t.after(() => client.dispose());
  await client.refresh();
  await assert.rejects(client.acknowledgeArchive("phone_session"));
  assert.equal(client.getSnapshot().session?.status, "ended");
  await assert.rejects(client.start(start));
  fail = false; await client.acknowledgeArchive("phone_session");
  assert.equal(client.getSnapshot().session, null);
  assert.deepEqual(actions.map((action) => action.action), ["archive", "archive"]);
});

test("missing server state does not claim an existing phone call ended", async (t) => {
  let current: PhoneView["session"] = session;
  const client = new PhoneClientController(async () => response({ config, session: current }));
  t.after(() => client.dispose());
  await client.refresh(); current = null; await client.refresh();
  assert.equal(client.getSnapshot().session?.status, "live");
  assert.match(client.getSnapshot().error, /Twilio konsolundan/);
});

test("operator commands and stop target current phone session with no new call", async (t) => {
  const actions: PhoneAction[] = [];
  const client = new PhoneClientController(async (_url, init) => {
    if (init?.method === "POST") actions.push(JSON.parse(String(init?.body)));
    return response({ config, session });
  });
  t.after(() => client.dispose());
  await client.refresh();
  await client.command("Basketboldan söz et.", "commentary");
  await client.stop();
  assert.deepEqual(actions.map((action) => action.action), ["command", "stop"]);
  assert.equal("sessionId" in actions[0] && actions[0].sessionId, "phone_session");
  assert.equal("sessionId" in actions[1] && actions[1].sessionId, "phone_session");
  assert.match("commandId" in actions[0] ? actions[0].commandId : "", /^[0-9a-f-]{36}$/);
});

test("visible active phone polling defaults to 250 ms and stays single-flight after repeated startPolling", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0;
  let resolveSlow!: (response: Response) => void;
  const client = new PhoneClientController(async () => {
    reads++;
    if (reads === 2) return new Promise((resolve) => { resolveSlow = resolve; });
    return response({ config, session });
  });
  t.after(() => client.dispose());
  client.startPolling(); client.startPolling(); client.startPolling();
  await client.refresh();
  assert.equal(reads, 1);
  t.mock.timers.tick(249); assert.equal(reads, 1);
  t.mock.timers.tick(1); assert.equal(reads, 2);
  client.startPolling();
  const pending = client.refresh();
  t.mock.timers.tick(1_000); assert.equal(reads, 2);
  resolveSlow(response({ config, session })); await pending;
  t.mock.timers.tick(249); assert.equal(reads, 2);
  t.mock.timers.tick(1); assert.equal(reads, 3);
  await client.refresh(); client.dispose();
  t.mock.timers.tick(1_000); assert.equal(reads, 3);
});

test("idle and hidden panels do not poll; visibility return recovers active and terminal snapshots", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0;
  let current: PhoneView["session"] = null;
  const client = new PhoneClientController(async () => { reads++; return response({ config, session: current }); });
  t.after(() => client.dispose());
  client.startPolling(); await client.refresh();
  t.mock.timers.tick(10_000); assert.equal(reads, 1);
  client.setVisible(false); current = session;
  t.mock.timers.tick(10_000); assert.equal(reads, 1);
  client.setVisible(true); assert.equal(reads, 2); await client.refresh();
  assert.equal(client.getSnapshot().session?.status, "live");
  t.mock.timers.tick(250); assert.equal(reads, 3); await client.refresh();
  client.setVisible(false);
  current = { ...session, status: "ended", endedAt: 5 };
  t.mock.timers.tick(10_000); assert.equal(reads, 3);
  client.setVisible(true); assert.equal(reads, 4); await client.refresh();
  assert.equal(client.getSnapshot().session?.status, "ended");
  t.mock.timers.tick(10_000); assert.equal(reads, 4);
  // Explicit refresh (also used on window focus) remains available while idle.
  await client.refresh(); assert.equal(reads, 5);
});

test("starting from idle resumes polling only after the POST finishes, without a duplicate dial", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0, posts = 0;
  let resolveStart!: (response: Response) => void;
  const client = new PhoneClientController(async (_url, init) => {
    if (init?.method === "POST") { posts++; return new Promise((resolve) => { resolveStart = resolve; }); }
    reads++; return response({ config, session: posts ? session : null });
  });
  t.after(() => client.dispose());
  client.startPolling(); await client.refresh();
  const starting = client.start(start);
  t.mock.timers.tick(1_000); await client.refresh();
  assert.equal(reads, 1); assert.equal(posts, 1);
  resolveStart(response({ config, session })); await starting;
  t.mock.timers.tick(249); assert.equal(reads, 1);
  t.mock.timers.tick(1); assert.equal(reads, 2); await client.refresh();
  assert.equal(posts, 1);
});

test("GET errors retry at 1 second while visible; hiding pauses recovery without clearing the call", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0, fail = false;
  const client = new PhoneClientController(async () => { reads++; if (fail) throw new Error("offline"); return response({ config, session }); });
  t.after(() => client.dispose());
  client.startPolling(); await client.refresh(); fail = true;
  t.mock.timers.tick(250); await client.refresh();
  assert.equal(reads, 2); assert.equal(client.getSnapshot().session?.status, "live");
  t.mock.timers.tick(999); assert.equal(reads, 2);
  t.mock.timers.tick(1); assert.equal(reads, 3); await client.refresh();
  client.setVisible(false); fail = false;
  t.mock.timers.tick(5_000); assert.equal(reads, 3);
  client.setVisible(true); assert.equal(reads, 4); await client.refresh();
  assert.equal(client.getSnapshot().error, "");
  t.mock.timers.tick(250); assert.equal(reads, 5); await client.refresh();
});

test("hidden initial mount delays discovery until visible and never loses an uncertain start", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0, posts = 0;
  const client = new PhoneClientController(async (_url, init) => {
    if (init?.method === "POST") { posts++; throw new Error("response lost"); }
    reads++; return response({ config, session: null });
  });
  t.after(() => client.dispose());
  client.setVisible(false); client.startPolling();
  t.mock.timers.tick(1_000); assert.equal(reads, 0);
  client.setVisible(true); await client.refresh();
  await assert.rejects(client.start(start));
  client.setVisible(false); t.mock.timers.tick(1_000);
  assert.equal(reads, 1); assert.equal(posts, 1);
  assert.equal(client.getSnapshot().startUncertain, true);
  client.setVisible(true); await client.refresh();
  assert.equal(reads, 2); assert.equal(client.getSnapshot().startUncertain, true);
  await assert.rejects(client.start(start), /mevcut telefon/);
  assert.equal(posts, 1);
});

test("HTTP 200 bridge-unavailable fallback retries at 1 second and stops after idle recovery", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0, available = false;
  const client = new PhoneClientController(async () => {
    reads++;
    return response({ config: { ...config, ready: available, bridgeAvailable: available }, session: null });
  });
  t.after(() => client.dispose());
  client.startPolling(); await client.refresh();
  assert.equal(reads, 1); assert.equal(client.getSnapshot().config?.bridgeAvailable, false);
  assert.equal(client.getSnapshot().startUncertain, false);
  t.mock.timers.tick(999); assert.equal(reads, 1);
  available = true;
  t.mock.timers.tick(1); assert.equal(reads, 2); await client.refresh();
  assert.equal(client.getSnapshot().config?.ready, true);
  t.mock.timers.tick(5_000); assert.equal(reads, 2);
  // Explicit refresh may discover an outage; hidden panels still pause retries.
  available = false; await client.refresh(); assert.equal(reads, 3);
  client.setVisible(false); t.mock.timers.tick(5_000); assert.equal(reads, 3);
  available = true; client.setVisible(true); assert.equal(reads, 4); await client.refresh();
  assert.equal(client.getSnapshot().config?.ready, true);
  t.mock.timers.tick(5_000); assert.equal(reads, 4);
});
