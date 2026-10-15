import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_VOICE, LIVE_VOICES, normalizeTurkishPhone, validatePhone, validateSessionRequest, validateSessionSettings } from "./validation";

const settings = { name: "Deniz", mission: "Türkçe kısa bir tanışma sohbeti yap.", limitMinutes: 10 };
const sdp = "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

test("Turkish phone validation accepts formatting but requires +90 and exactly ten national digits", () => {
  assert.equal(normalizeTurkishPhone(" +90 (532) 123-45-67 "), "+905321234567");
  assert.equal(validatePhone("+90 (532) 123-45-67"), null);
  assert.equal(validatePhone(""), null);
  for (const phone of ["05321234567", "+9053212345", "+9053212345678", "+900321234567", "+90532123456x", "+44321234567"]) {
    assert.ok(validatePhone(phone), phone);
  }
  assert.ok(validatePhone("", { required: true }));
});

test("only supported GPT-Live voices are accepted and omission preserves cedar", () => {
  const defaults = validateSessionSettings(settings);
  assert.ok(defaults.ok);
  if (defaults.ok) assert.equal(defaults.value.voice, DEFAULT_VOICE);
  for (const voice of LIVE_VOICES) {
    const result = validateSessionRequest({ ...settings, voice, sdp });
    assert.ok(result.ok);
    if (result.ok) assert.equal(result.value.voice, voice);
  }
  for (const voice of ["alloy", "", null, 1, { id: "cedar" }]) {
    assert.equal(validateSessionRequest({ ...settings, voice, sdp }).ok, false);
  }
});

test("Browser Test needs a real name and mission but no phone", () => {
  const result = validateSessionSettings(settings);
  assert.equal(result.ok, true);
  assert.equal(validateSessionSettings({ ...settings, phone: "+90 532 123 45 67" }).ok, true);
  for (const input of [
    { ...settings, name: " " },
    { ...settings, name: "A\nB" },
    { ...settings, name: "A".repeat(81) },
    { ...settings, mission: " " },
    { ...settings, mission: "x".repeat(6001) },
    { ...settings, phone: 5321234567 },
    { ...settings, limitMinutes: 0 },
    { ...settings, limitMinutes: 61 },
    { ...settings, limitMinutes: 1.5 },
    { ...settings, limitMinutes: "10" },
  ]) assert.equal(validateSessionSettings(input).ok, false);
});

test("session request rejects unrecognized controls and non-audio SDP before billing", () => {
  assert.equal(validateSessionRequest({ ...settings, sdp }).ok, true);
  for (const input of [
    { ...settings, sdp, model: "other-model" },
    { ...settings, sdp, apiKey: "caller-key" },
    { ...settings, sdp, transport: "sip" },
    { ...settings, sdp: "v=0\r\nm=video 9 RTP/AVP 96\r\n" },
    { ...settings, sdp: "not SDP" },
    { ...settings, sdp: `${sdp}${"x".repeat(50_000)}` },
    [], null,
  ]) assert.equal(validateSessionRequest(input).ok, false);
});
