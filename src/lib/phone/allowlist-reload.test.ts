import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { reloadPhoneAllowlist } from "./allowlist-reload";
import { readPhoneConfig } from "./config";
import { createPhoneServers } from "./http-server";
import { PhoneManager } from "./manager";

// Synthetic values only. These tests never read project environment files or
// connect to Twilio/OpenAI; even the successful dialing path uses a fake provider.
const firstNumber = "+905320000000";
const secondNumber = "+905330000000";
const deniedNumber = "+905340000000";
const environment = {
  OPENAI_API_KEY: "SIMULATED_OPENAI_KEY",
  TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`,
  TWILIO_AUTH_TOKEN: "b".repeat(32),
  TWILIO_PHONE_NUMBER: "+16620000000",
  TWILIO_ALLOWED_NUMBERS: firstNumber,
  PUBLIC_MEDIA_BASE_URL: "https://allowlist-test.ngrok.app",
  TWILIO_VOICE_PRICE_PER_MINUTE_USD: "0.2",
};

test("allowlist reload applies additions and removals without replacing unrelated startup configuration", async () => {
  const directory = await mkdtemp(join(tmpdir(), "davut-allowlist-reload-"));
  const path = join(directory, ".env.local");
  const config = readPhoneConfig(environment);
  config.missing.push("PUBLIC_MEDIA_BASE_URL");
  const unchanged = { ...config, allowedNumbers: undefined, missing: undefined };
  try {
    await writeFile(path, `TWILIO_ALLOWED_NUMBERS="${firstNumber}, +90 (533) 000-00-00"\nOPENAI_API_KEY=DO_NOT_REPLACE\n`);
    reloadPhoneAllowlist(config, path);
    assert.deepEqual(config.allowedNumbers, [firstNumber, secondNumber]);
    assert.deepEqual(config.missing, ["PUBLIC_MEDIA_BASE_URL"]);
    await writeFile(path, `TWILIO_ALLOWED_NUMBERS=${secondNumber}\n`);
    reloadPhoneAllowlist(config, path);
    assert.deepEqual(config.allowedNumbers, [secondNumber]);
    assert.deepEqual({ ...config, allowedNumbers: undefined, missing: undefined }, unchanged);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("missing and malformed local allowlists fail closed, then recover from a valid file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "davut-allowlist-invalid-"));
  const path = join(directory, ".env.local");
  const config = readPhoneConfig(environment);
  try {
    for (const contents of [
      undefined,
      "OTHER_SETTING=present\n",
      "TWILIO_ALLOWED_NUMBERS=\n",
      `TWILIO_ALLOWED_NUMBERS=${firstNumber},invalid\n`,
      `TWILIO_ALLOWED_NUMBERS=${Array.from({ length: 11 }, (_, index) => `+9053200000${String(index).padStart(2, "0")}`).join(",")}\n`,
    ]) {
      if (contents === undefined) await rm(path, { force: true });
      else await writeFile(path, contents);
      reloadPhoneAllowlist(config, path);
      assert.deepEqual(config.allowedNumbers, [], "invalid configuration must not retain old permissions or accept a valid subset");
      assert.deepEqual(config.missing, ["TWILIO_ALLOWED_NUMBERS"]);
      reloadPhoneAllowlist(config, path);
      assert.deepEqual(config.missing, ["TWILIO_ALLOWED_NUMBERS"], "repeated refresh does not duplicate configuration errors");
    }
    await writeFile(path, `TWILIO_ALLOWED_NUMBERS=${secondNumber}\n`);
    reloadPhoneAllowlist(config, path);
    assert.deepEqual(config.allowedNumbers, [secondNumber]);
    assert.deepEqual(config.missing, []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("private control refreshes idle views and revalidates stale start requests before any provider call", async () => {
  const directory = await mkdtemp(join(tmpdir(), "davut-allowlist-control-"));
  const path = join(directory, ".env.local");
  const socketPath = join(directory, "control.sock");
  const config = readPhoneConfig(environment);
  const calls: string[] = [];
  const manager = new PhoneManager(config, {
    provider: {
      create: async ({ to }) => { calls.push(to); return { sid: `CA${"c".repeat(32)}`, status: "queued" }; },
      end: async (sid, status) => ({ sid, status, duration: "0" }),
    },
    openLive: () => { throw new Error("Test must never create an external audio connection"); },
  });
  let refreshes = 0;
  const servers = createPhoneServers(config, manager, {
    refreshAllowlist: () => { refreshes++; reloadPhoneAllowlist(config, path); },
  });
  const control = (payload?: Record<string, unknown>) => new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    const req = request({ socketPath, path: "/control", method: payload ? "POST" : "GET", headers: payload ? { "Content-Type": "application/json" } : undefined }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
    });
    req.on("error", reject);
    req.end(payload ? JSON.stringify(payload) : undefined);
  });
  const start = (phone: string) => control({
    action: "start", requestId: randomUUID(), confirmed: true, name: "Simülasyon",
    phone, mission: "Sadece yerel izin listesi testi.", voice: "cedar", limitMinutes: 2,
  });
  try {
    await writeFile(path, `TWILIO_ALLOWED_NUMBERS=${firstNumber}\n`);
    servers.control.listen(socketPath);
    await once(servers.control, "listening");
    let response = await control();
    assert.equal(response.status, 200);
    assert.deepEqual((response.body.config as { allowedNumbers: string[] }).allowedNumbers, [firstNumber]);

    // The browser still knows the first list: POST must read the changed file
    // itself rather than trusting a previously fetched configuration snapshot.
    await writeFile(path, `TWILIO_ALLOWED_NUMBERS=${secondNumber}\n`);
    response = await start(firstNumber);
    assert.equal(response.status, 403);
    assert.equal(response.body.code, "PHONE_NOT_ALLOWED");
    assert.deepEqual(calls, []);
    response = await control();
    assert.deepEqual((response.body.config as { allowedNumbers: string[] }).allowedNumbers, [secondNumber]);
    response = await start(deniedNumber);
    assert.equal(response.status, 403);
    assert.deepEqual(calls, []);

    // Removing the file must also revoke permissions, without a provider call.
    await rm(path);
    response = await start(secondNumber);
    assert.equal(response.status, 403);
    assert.deepEqual(calls, []);
    await writeFile(path, `TWILIO_ALLOWED_NUMBERS=${secondNumber}\n`);
    response = await start(secondNumber);
    assert.equal(response.status, 200);
    assert.deepEqual(calls, [secondNumber]);

    const beforeActivePolling = refreshes;
    await writeFile(path, `TWILIO_ALLOWED_NUMBERS=${firstNumber}\n`);
    await control();
    await control();
    assert.equal(refreshes, beforeActivePolling, "active call polling must not read configuration on every audio-session update");
    assert.equal(manager.getSnapshot()?.status, "connecting", "an allowlist edit does not interrupt the existing session");
  } finally {
    await manager.shutdown();
    if (servers.control.listening) await new Promise<void>((resolve, reject) => servers.control.close((error) => error ? reject(error) : resolve()));
    servers.websocket.close();
    await rm(directory, { recursive: true, force: true });
  }
});
