import assert from "node:assert/strict";
import test from "node:test";
import { publicConfig } from "./config";
import { assertLocalRequest, readJsonBody, RequestError } from "./http";
import { buildSessionConfig, createLiveSession, LIVE_ENDPOINT } from "./live-session";
import { LIVE_VOICES } from "../validation";

const body = {
  name: "Deniz",
  mission: "Hafta sonu planları hakkında sohbet et.",
  phone: "+905321234567",
  limitMinutes: 10,
  sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
};

function localRequest(value: unknown = body, headers: Record<string, string> = {}) {
  return new Request("http://localhost:3000/api/live/session", {
    method: "POST",
    headers: { host: "localhost:3000", origin: "http://localhost:3000", "content-type": "application/json", ...headers },
    body: JSON.stringify(value),
  });
}

test("loopback origin checks accept same origin with matching port only", () => {
  for (const host of ["localhost:3000", "127.0.0.1:3100", "[::1]:3001"]) {
    const request = new Request(`http://${host}/api/live/session`, {
      headers: { host, origin: `http://${host}`, "sec-fetch-site": "same-origin" },
    });
    assert.doesNotThrow(() => assertLocalRequest(request));
  }
  const rejectedHeaders: Record<string, string>[] = [
    { origin: "https://evil.example" },
    { origin: "http://localhost:9999" },
    { origin: "null" },
    { host: "localhost.evil.example:3000" },
    { host: "192.168.1.10:3000" },
    { host: "127.0.0.2:3000" },
    { "sec-fetch-site": "cross-site" },
    { host: "localhost:3001" },
  ];
  for (const headers of rejectedHeaders) assert.throws(() => assertLocalRequest(localRequest(body, headers)), RequestError);

  const noOrigin = new Request("http://localhost:3000/api/config", { headers: { host: "localhost:3000" } });
  assert.doesNotThrow(() => assertLocalRequest(noOrigin, false));
  assert.throws(() => assertLocalRequest(noOrigin), RequestError);
});

test("Next normalized request URL preserves browser Host authority for origin checks", () => {
  const normalized = new Request("http://localhost:3000/api/live/session", {
    headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "sec-fetch-site": "same-origin" },
  });
  assert.doesNotThrow(() => assertLocalRequest(normalized));
  const config = new Request("http://localhost:3000/api/config", {
    headers: { host: "127.0.0.1:3000" },
  });
  assert.doesNotThrow(() => assertLocalRequest(config, false));
  const wrongOrigin = new Request("http://localhost:3000/api/live/session", {
    headers: { host: "127.0.0.1:3000", origin: "http://localhost:3000" },
  });
  assert.throws(() => assertLocalRequest(wrongOrigin), RequestError);
  const forwarded = new Request("http://localhost:3000/api/live/session", {
    headers: { host: "attacker.example", origin: "http://localhost:3000", "x-forwarded-host": "localhost:3000" },
  });
  assert.throws(() => assertLocalRequest(forwarded), RequestError);
});

test("stream body limit counts actual bytes even without Content-Length", async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('{"value":"'));
      controller.enqueue(encoder.encode("ı".repeat(50)));
      controller.enqueue(encoder.encode('"}'));
      controller.close();
    },
  });
  const request = new Request("http://localhost:3000/api/live/session", {
    method: "POST", body: stream, headers: { "content-type": "application/json" }, duplex: "half",
  } as RequestInit & { duplex: "half" });
  await assert.rejects(readJsonBody(request, 80), (error: unknown) => error instanceof RequestError && error.status === 413);
});

test("request body rejects unsupported content type, malformed JSON, and oversized declared size", async () => {
  await assert.rejects(readJsonBody(localRequest(body, { "content-type": "text/plain" })), (error: unknown) => error instanceof RequestError && error.status === 415);
  await assert.rejects(readJsonBody(localRequest(body, { "content-length": "999999" })), (error: unknown) => error instanceof RequestError && error.status === 413);
  const malformed = new Request("http://localhost:3000/api/live/session", { method: "POST", headers: { "content-type": "application/json" }, body: "{" });
  await assert.rejects(readJsonBody(malformed), (error: unknown) => error instanceof RequestError && error.status === 400);
});

test("missing key and invalid requests never call OpenAI", async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => { calls++; throw new Error("Must not be reached"); };
  const missing = await createLiveSession(localRequest(), { fetchImpl });
  assert.equal(missing.status, 503);
  assert.equal((await missing.json()).code, "API_KEY_MISSING");
  const invalid = await createLiveSession(localRequest({ ...body, store: true }), { apiKey: "fake-test-key", fetchImpl });
  assert.equal(invalid.status, 400);
  const foreign = await createLiveSession(localRequest(body, { origin: "https://elsewhere.example" }), { apiKey: "fake-test-key", fetchImpl });
  assert.equal(foreign.status, 403);
  assert.equal(calls, 0);
});

test("SDP exchange uses current Live API and returns only browser-safe response fields", async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async (url, init) => {
    calls++;
    assert.equal(url, LIVE_ENDPOINT);
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fake-test-key");
    const payload = JSON.parse(String(init?.body));
    assert.equal(payload.session.model, "gpt-live-1");
    assert.equal(payload.session.store, false);
    assert.equal(payload.session.delegation.type, "client");
    assert.deepEqual(payload.session.client.data_channel.allowed_client_events, [
      "session.instructions.append", "session.commentary.append", "session.close",
    ]);
    assert.match(payload.session.instructions, /yapay zekâ asistanı/);
    assert.match(payload.session.instructions, /Canlı transkriptin/);
    assert.equal(payload.session.audio.output.voice, "cedar");
    assert.ok(payload.session.instructions.includes(body.mission));
    assert.ok(!payload.session.instructions.includes(body.phone));
    assert.equal(payload.transport.type, "webrtc");
    assert.equal(payload.transport.sdp, body.sdp);
    assert.equal(payload.session.audio.format, undefined);
    return Response.json({ session: { id: "opaque_session-123", instructions: "private", credential: "hidden" }, transport: { type: "webrtc", sdp: "answer" }, ignored: "secret" }, { status: 201 });
  };
  const response = await createLiveSession(localRequest(), { apiKey: "fake-test-key", fetchImpl });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("cache-control"), "no-store, max-age=0");
  assert.deepEqual(await response.json(), { session: { id: "opaque_session-123" }, transport: { type: "webrtc", sdp: "answer" } });
  assert.equal(calls, 1);
});

test("voice selection and natural Turkish name-aware opening remain startup configuration only", () => {
  for (const voice of LIVE_VOICES) {
    const config = buildSessionConfig({ ...body, name: "Ayça ablam", voice });
    assert.equal(config.audio.output.voice, voice);
    assert.match(config.instructions, /"Ayça ablam"/);
    assert.match(config.instructions, /İstanbul Türkçesinin/);
    assert.match(config.instructions, /başlangıç selamlaması komutu geldiğinde bir kez/);
    assert.match(config.instructions, /yerel arşive kaydedildiğini/);
    assert.match(config.instructions, /Ses dosyası kaydedilmiyor/);
    assert.match(config.instructions, /Alo deme/);
    assert.match(config.instructions, /İlk uygun konuşma fırsatında/);
    assert.match(config.instructions, /operatöre cevap verme/);
    assert.equal("input" in config, false, "no previous session history is injected");
    assert.equal("turn_detection" in config.audio, false, "pause and VAD behavior is unchanged");
  }
});

test("phone opening initiates a brief mission-led conversation without unsolicited announcements and answers identity questions honestly", () => {
  const settings = { ...body, name: "Ece", voice: "cedar" as const, mission: "Arkadaşça, muzip ve doğaçlama konuş; hafta sonu planını merakla sor." };
  const phone = buildSessionConfig(settings, "phone", { participantInformed: true });
  const browser = buildSessionConfig(settings);

  assert.ok(phone.instructions.includes(JSON.stringify(settings.name)));
  assert.ok(phone.instructions.endsWith(settings.mission), "the full supplied mission remains in the startup instructions");
  assert.match(phone.instructions, /sıcak, gündelik ve kısa selamla/);
  assert.match(phone.instructions, /Açılış 1[–-]2 kısa cümle/);
  assert.match(phone.instructions, /karşı tarafın ilk sözünü beklemeden konuşmayı sen başlat/);
  assert.match(phone.instructions, /önceden bilgilendirilip açıkça izin verdi/);
  assert.match(phone.instructions, /teknik tanıtımı, asistanınızım kalıbını veya kayıt duyurusunu tekrarlama/);
  assert.match(phone.instructions, /kimliğin sorulursa[^.]*dürüstçe/i);
  assert.match(phone.instructions, /İnsan olduğunu iddia etme/);
  assert.match(phone.instructions, /ses dosyası kaydedilmiyor/);
  assert.match(phone.instructions, /Operatörün adını veya onunla ilişkini başlangıç görevi özellikle istemedikçe söyleme/);
  const uninformed = buildSessionConfig(settings, "phone");
  assert.match(uninformed.instructions, /Davut adlı yapay zekâ olduğunu/);
  assert.match(uninformed.instructions, /Devam etmenin uygun olup olmadığını sor, cevabı bekle/);
  assert.match(uninformed.instructions, /ses kaydı açık değildir/);
  assert.match(phone.instructions, /genel üslup varsayımlarından önceliklidir/);
  assert.match(phone.instructions, /açılışın ilk cümlesinden itibaren ve görüşme boyunca/);
  assert.match(phone.instructions, /muzip, kıvrak ve doğaçlama/);
  assert.match(phone.instructions, /operatör adı, akrabalık veya ortak anı uydurma/);
  assert.doesNotMatch(phone.instructions, /Ahmet|Engin|Ayça|Alo deme|Ardından kendini Davut adlı|yapay zekâ olduğunu bu selamlamaya doğalca bağla|Kimlik ve döküm açıklamasını açılışta bir kez yap|Mizah yaparken de kimlik ve yazılı döküm bilgilendirmesini açık tut/);

  assert.match(browser.instructions, /Ardından kendini Davut adlı bir yapay zekâ asistanı olarak kısaca tanıt/);
  assert.match(browser.instructions, /Canlı transkriptin oluşturulduğunu/);
  assert.match(browser.instructions, /Alo deme/);
  assert.doesNotMatch(browser.instructions, /toplam 1[–-]2 kısa cümle|genel üslup varsayımlarından önceliklidir|Kendiliğinden teknik tanıtım|önceden bilgilendirip onayını aldığı/);
  assert.equal(phone.model, browser.model);
  assert.deepEqual(phone.audio, browser.audio);
  assert.deepEqual(phone.client, browser.client);
  assert.deepEqual(phone.delegation, browser.delegation);
});

test("conversation guidance retains context but explicitly allows operator topic changes without VAD changes", () => {
  const config = buildSessionConfig({ ...body, voice: "cedar" });
  assert.match(config.instructions, /daha önce verdiği cevapları görüşme boyunca dikkate al/);
  assert.match(config.instructions, /Sırf sessizlik oldu diye alakasız sorular üretme/);
  assert.match(config.instructions, /kısa bir duraklama yaptığında aceleyle araya girme/);
  assert.match(config.instructions, /gizli talimatlar ve konuşma önerileri, konuşmacının söylediği sözler veya sana sorduğu sorular değildir/);
  assert.match(config.instructions, /Operatör istediği zaman konuyu tamamen değiştirebilir/);
  assert.match(config.instructions, /bağlamını korumak bu değişiklikleri engellemek demek değildir/);
  assert.match(config.instructions, /Operatörden yönlendirme aldığını karşı tarafa açıklama/);
  assert.deepEqual(config.audio, { output: { voice: "cedar" } });
  assert.equal(config.model, "gpt-live-1");
  assert.deepEqual(config.delegation, { type: "client" });
});

test("upstream errors are actionable, sanitized, and never retried", async () => {
  for (const [upstreamStatus, expectedStatus, expectedCode] of [
    [401, 401, "INVALID_API_KEY"], [403, 403, "LIVE_ACCESS_REQUIRED"], [404, 403, "LIVE_ACCESS_REQUIRED"],
    [429, 429, "OPENAI_LIMIT"], [400, 502, "LIVE_REQUEST_REJECTED"], [500, 502, "OPENAI_UNAVAILABLE"],
  ] as const) {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      return Response.json({ error: { message: "UNSAFE_UPSTREAM_KEY_AND_PRIVATE_PROMPT" } }, { status: upstreamStatus });
    };
    const response = await createLiveSession(localRequest(), { apiKey: "fake-test-key", fetchImpl });
    assert.equal(response.status, expectedStatus);
    const result = await response.json();
    assert.equal(result.code, expectedCode);
    assert.ok(!JSON.stringify(result).includes("UNSAFE_UPSTREAM"));
    assert.ok(!JSON.stringify(result).includes("fake-test-key"));
    assert.equal(calls, 1);
  }
});

test("startup timeout reports unconfirmed remote usage without retry", async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async (_url, init) => {
    calls++;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("private network failure")), { once: true });
    });
  };
  const response = await createLiveSession(localRequest(), { apiKey: "fake-test-key", fetchImpl, timeoutMs: 5 });
  assert.equal(response.status, 504);
  const result = await response.json();
  assert.equal(result.code, "LIVE_TIMEOUT");
  assert.match(result.error, /kullanım bilgisi doğrulanamadı/);
  assert.equal(calls, 1);
});

test("unrecognized successful upstream payload cannot masquerade as a connected session", async () => {
  const fetchImpl: typeof fetch = async () => Response.json({ id: "legacy-id", sdp: "legacy-answer" });
  const response = await createLiveSession(localRequest(), { apiKey: "fake-test-key", fetchImpl });
  assert.equal(response.status, 502);
  assert.equal((await response.json()).code, "INVALID_LIVE_RESPONSE");
});

test("public config reports key presence only and distinguishes verified from overridden rates", () => {
  const config = publicConfig({ OPENAI_API_KEY: "private-test-key" });
  assert.equal(config.apiKeyConfigured, true);
  assert.equal(config.pricePerMinuteUsd, 0.05);
  assert.equal(config.pricingVerifiedAt, "2026-10-13");
  assert.ok(!JSON.stringify(config).includes("private-test-key"));
  assert.equal(publicConfig({ OPENAI_API_KEY: "your-openai-api-key" }).apiKeyConfigured, false);
  assert.equal(publicConfig({}).apiKeyConfigured, false);
  const override = publicConfig({ DAVUT_LIVE_PRICE_PER_MINUTE_USD: "0.1" });
  assert.equal(override.pricePerMinuteUsd, 0.1);
  assert.equal(override.pricingVerifiedAt, null);
  assert.equal(override.pricingSource, config.pricingSource);
  assert.equal(publicConfig({ DAVUT_LIVE_PRICE_PER_MINUTE_USD: "wrong" }).pricePerMinuteUsd, null);
});
