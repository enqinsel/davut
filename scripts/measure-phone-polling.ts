import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { setTimeout as wait } from "node:timers/promises";
import { PhoneClientController } from "../src/lib/phone/client-controller";
import { createInitialState } from "../src/lib/live/protocol";
import type { PhoneConfiguration } from "../src/lib/phone/types";

// Synthetic timing only: no environment files, credentials, real session or network.
const FAKE_GET_MS = 20;
const FRAGMENT_INTERVAL_MS = 25;
const GENERATION_MS = 2_000;
const config: PhoneConfiguration = {
  ready: true, bridgeAvailable: true, missing: [], allowedNumbers: [], fromNumber: null,
  limitMinutes: 2, twilioVoicePricePerMinuteUsd: null,
  twilioMediaPricePerMinuteUsd: null, openAiPricePerMinuteUsd: null,
};

async function measure(pollMs: number) {
  const arrivals = new Map<string, number>();
  const observed = new Set<string>();
  const delays: number[] = [];
  const session = { ...createInitialState(), status: "live" as const,
    localSessionId: "synthetic", sessionType: "phone" as const };
  let gets = 0, inFlight = 0, maxInFlight = 0;
  const client = new PhoneClientController(async (url, init) => {
    assert.equal(url, "/api/phone");
    assert.equal(init?.method, "GET");
    assert.equal(init?.body, undefined);
    gets++;
    maxInFlight = Math.max(maxInFlight, ++inFlight);
    const snapshot = structuredClone(session);
    try {
      await wait(FAKE_GET_MS, undefined, { signal: init?.signal ?? undefined });
      return Response.json({ config, session: snapshot });
    } finally { inFlight--; }
  }, pollMs);
  client.subscribe(() => {
    for (const fragment of client.getSnapshot().session?.transcripts ?? []) {
      if (observed.has(fragment.id)) continue;
      observed.add(fragment.id);
      delays.push(performance.now() - arrivals.get(fragment.id)!);
    }
  });
  client.startPolling();
  const producer = setInterval(() => {
    const id = String(arrivals.size + 1);
    arrivals.set(id, performance.now());
    const startMs = arrivals.size * FRAGMENT_INTERVAL_MS;
    session.transcripts.push({ id, speaker: "davut", text: "sentetik", startMs, endMs: startMs + 20 });
  }, FRAGMENT_INTERVAL_MS);
  try {
    await wait(GENERATION_MS);
    clearInterval(producer);
    await wait(pollMs + FAKE_GET_MS + 100);
    assert.equal(maxInFlight, 1, "Polling requests must remain single-flight.");
    assert.equal(observed.size, arrivals.size, "Every synthetic fragment must arrive.");
    assert.ok(delays.length > 0);
    delays.sort((a, b) => a - b);
    return {
      pollMs, fakeGetMs: FAKE_GET_MS, fragmentIntervalMs: FRAGMENT_INTERVAL_MS,
      generationMs: GENERATION_MS, received: delays.length, gets, maxInFlight,
      meanMs: Math.round(delays.reduce((sum, value) => sum + value, 0) / delays.length),
      p95Ms: Math.round(delays[Math.ceil(delays.length * 0.95) - 1]),
      maxMs: Math.round(delays.at(-1)!),
    };
  } finally { clearInterval(producer); client.dispose(); }
}

async function main() {
  const originalFetch = globalThis.fetch;
  let networkAttempts = 0;
  globalThis.fetch = async () => { networkAttempts++; throw new Error("Network is disabled in this simulation."); };
  try {
    const results = [await measure(700), await measure(250)];
    assert.equal(networkAttempts, 0);
    console.log(JSON.stringify({ syntheticOnly: true, metric: "fragment-to-controller-subscriber", networkAttempts, results }, null, 2));
  } finally { globalThis.fetch = originalFetch; }
}

void main().catch(() => { console.error("Sentetik polling ölçümü başarısız oldu."); process.exitCode = 1; });
