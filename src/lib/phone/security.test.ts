import test from "node:test";
import assert from "node:assert/strict";
import twilio from "twilio";
import { phonePublicConfig, readPhoneConfig } from "./config";
import { phoneRoute } from "./proxy";
import { twilioPath, validTwilioSignature } from "./signature";
import { validatePhoneAction } from "./validation";

const env = { OPENAI_API_KEY: "unit-test-only", TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`, TWILIO_AUTH_TOKEN: "b".repeat(32), TWILIO_PHONE_NUMBER: "+12025550123", PUBLIC_MEDIA_BASE_URL: "https://unit.ngrok.app", TWILIO_ALLOWED_NUMBERS: "+90 532 123 45 67", TWILIO_VOICE_PRICE_PER_MINUTE_USD: "0.2", TWILIO_MEDIA_PRICE_PER_MINUTE_USD: "0.004" };
const id = "00000000-0000-4000-8000-000000000001";
const start = { action: "start", name: "Ayça", phone: "+905321234567", mission: "Türkçe sohbet et.", voice: "cedar", limitMinutes: 2, confirmed: true, requestId: id };

test("phone configuration fails closed without exact approved mobile numbers and never exposes credentials", () => {
  const config = readPhoneConfig(env);
  assert.equal(config.missing.length, 0);
  assert.deepEqual(config.allowedNumbers, ["+905321234567"]);
  const publicValue = phonePublicConfig(config);
  assert.equal(publicValue.ready, true);
  for (const secret of [env.OPENAI_API_KEY, env.TWILIO_AUTH_TOKEN, env.TWILIO_ACCOUNT_SID]) assert.ok(!JSON.stringify(publicValue).includes(secret));
  for (const numbers of ["", "+902121234567", "+905321234567,*", "+905321234567,+905invalid"]) {
    assert.equal(phonePublicConfig(readPhoneConfig({ ...env, TWILIO_ALLOWED_NUMBERS: numbers })).ready, false);
  }
  assert.equal(phonePublicConfig(config, false).ready, false);
});

test("allowlist and submitted numbers share canonical normalization without accepting another mobile", () => {
  const config = readPhoneConfig({ ...env, TWILIO_ALLOWED_NUMBERS: " +90 (532) 123-45-67 " });
  assert.equal(config.missing.length, 0);
  for (const phone of ["+905321234567", " +90 (532) 123-45-67 "]) {
    const action = validatePhoneAction({ ...start, phone });
    assert.equal(action.action, "start");
    if (action.action !== "start") throw new Error("Expected a start action");
    assert.equal(config.allowedNumbers.includes(action.phone), true);
  }
  const denied = validatePhoneAction({ ...start, phone: "+90 (532) 123-45-68" });
  if (denied.action !== "start") throw new Error("Expected a start action");
  assert.equal(config.allowedNumbers.includes(denied.phone), false);
});

test("public media URL must be HTTPS authority only; missing tariffs remain unknown", () => {
  for (const value of ["http://unit.ngrok.app", "https://localhost", "https://127.0.0.1", "https://unit.ngrok.app/private", "https://user:pass@unit.ngrok.app", "https://unit.ngrok.app?key=secret", "https://unit.ngrok.app:3000", "https://unit.local", "https://your-domain.ngrok.app"]) {
    assert.ok(readPhoneConfig({ ...env, PUBLIC_MEDIA_BASE_URL: value }).missing.includes("PUBLIC_MEDIA_BASE_URL"));
  }
  assert.equal(readPhoneConfig({ ...env, TWILIO_VOICE_PRICE_PER_MINUTE_USD: "" }).twilioVoicePricePerMinuteUsd, null);
  assert.equal(readPhoneConfig({ ...env, TWILIO_MEDIA_PRICE_PER_MINUTE_USD: "NaN" }).twilioMediaPricePerMinuteUsd, null);
  assert.equal(readPhoneConfig({ ...env, TWILIO_VOICE_PRICE_PER_MINUTE_USD: "0" }).twilioVoicePricePerMinuteUsd, 0);
});

test("phone actions require confirmation, mobile destination, UUID, two-minute cap and bounded supported commands", () => {
  assert.deepEqual(validatePhoneAction(start), start);
  for (const value of [{ ...start, confirmed: false }, { ...start, requestId: "retry" }, { ...start, limitMinutes: 10 }, { ...start, phone: "+902121234567" }, { ...start, endpoint: "https://attacker.invalid" }, { action: "__proto__" }]) assert.throws(() => validatePhoneAction(value));
  assert.equal(validatePhoneAction({ action: "command", sessionId: id, commandId: id, kind: "commentary", content: " Basketboldan bahset. " }).action, "command");
  assert.throws(() => validatePhoneAction({ action: "command", sessionId: id, commandId: id, kind: "session.close", content: "x" }));
  assert.throws(() => validatePhoneAction({ action: "command", sessionId: id, commandId: id, kind: "commentary", content: "a".repeat(9000) }));
});

test("Twilio SDK validates exact public webhook URL and all form parameters", () => {
  const config = readPhoneConfig(env);
  const path = `/twilio/status/${id}`;
  const params = { AccountSid: env.TWILIO_ACCOUNT_SID, CallSid: `CA${"c".repeat(32)}`, CallStatus: "completed", CallDuration: "35", SequenceNumber: "4" };
  const signature = twilio.getExpectedTwilioSignature(config.authToken, `${config.publicBaseUrl}${path}`, params);
  assert.equal(validTwilioSignature(config, signature, path, params), true);
  assert.equal(validTwilioSignature(config, signature, path, { ...params, CallDuration: "5" }), false);
  assert.equal(validTwilioSignature(config, signature, `${path}/other`, params), false);
  assert.equal(validTwilioSignature(config, "", path, params), false);
  assert.equal(validTwilioSignature({ ...config, publicBaseUrl: "https://different.ngrok.app" }, signature, path, params), false);
});

test("WebSocket handshakes are signature checked and paths cannot reach management APIs", () => {
  const config = readPhoneConfig(env);
  const path = `/twilio/media/${id}`;
  for (const url of [`${config.publicBaseUrl}${path}`, `${config.publicBaseUrl.replace("https:", "wss:")}${path}/`]) {
    const signature = twilio.getExpectedTwilioSignature(config.authToken, url, {});
    assert.equal(validTwilioSignature(config, signature, path, {}, true), true);
  }
  assert.equal(twilioPath(path, "media"), id);
  for (const value of ["/control", "/api/phone", `${path}?sessionId=x`, `${path}/../control`, "/twilio/media/not-a-uuid"]) assert.equal(twilioPath(value, "media"), null);
});

function request(method: string, payload?: unknown, origin = "http://127.0.0.1:3000") {
  return new Request("http://127.0.0.1:3000/api/phone", { method, headers: { host: "127.0.0.1:3000", origin, "content-type": "application/json" }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
}

test("phone management rejects cross-origin and invalid requests before the bridge", async () => {
  let calls = 0;
  const dependencies = { bridge: async () => { calls++; return { status: 200, data: {} }; } };
  assert.equal((await phoneRoute(request("POST", start, "https://other.example"), dependencies)).status, 403);
  assert.equal((await phoneRoute(request("POST", { ...start, confirmed: false }), dependencies)).status, 400);
  assert.equal(calls, 0);
  assert.equal((await phoneRoute(request("POST", start), dependencies)).status, 200);
  assert.equal(calls, 1);
});

test("healthy phone bridge is the authoritative allowlist instead of the Next environment fallback", async () => {
  const serverView = {
    config: phonePublicConfig(readPhoneConfig({ ...env, TWILIO_ALLOWED_NUMBERS: "+905320000002" })),
    session: null,
  };
  const response = await phoneRoute(request("GET"), {
    environment: env,
    bridge: async () => ({ status: 200, data: serverView }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);
  const view = await response.json();
  assert.deepEqual(view, serverView);
  assert.equal(view.config.allowedNumbers.includes(start.phone), false);
});

test("unavailable bridge reports setup for GET and never retries an ambiguous dial POST", async () => {
  let calls = 0;
  const dependencies = { environment: env, bridge: async () => { calls++; throw new Error("simulated secret-rich transport error"); } };
  const config = await (await phoneRoute(request("GET"), dependencies)).json();
  assert.equal(config.config.bridgeAvailable, false);
  assert.equal(config.config.ready, false);
  assert.equal(config.session, null);
  const response = await phoneRoute(request("POST", start), dependencies);
  assert.equal(response.status, 503);
  assert.ok(!(await response.text()).includes("secret-rich"));
  assert.equal(calls, 2);
});
