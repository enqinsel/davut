import assert from "node:assert/strict";
import test from "node:test";
import { browserAudioError } from "./browser-transport";
import { liveServiceErrorMessage, localErrorMessage, UserFacingError } from "./error-messages";

test("native microphone failures show actionable Turkish without exposing browser messages", () => {
  const failures = [
    ["NotFoundError", /Bluetooth kulaklığınızı bağlayın/],
    ["NotAllowedError", /Mikrofon erişimine izin verilmedi/],
    ["NotReadableError", /diğer uygulamaları kapatın/],
    ["OverconstrainedError", /Mikrofon listesini yenileyip/],
    ["SecurityError", /localhost veya HTTPS/],
  ] as const;
  for (const [name, expected] of failures) {
    const message = browserAudioError(new DOMException("PRIVATE_BROWSER_MESSAGE", name));
    assert.match(message, expected);
    assert.doesNotMatch(message, /PRIVATE_BROWSER_MESSAGE/);
  }
  assert.equal(localErrorMessage(new UserFacingError("Güvenli uygulama açıklaması."), "Yedek açıklama."), "Güvenli uygulama açıklaması.");
  assert.match(browserAudioError(new TypeError("Failed to fetch PRIVATE_URL")), /Ağ bağlantısını/);
  assert.doesNotMatch(browserAudioError(new Error("PRIVATE_CONTEXT")), /PRIVATE_CONTEXT/);
});

test("service errors retain diagnostic codes while private messages and malformed codes stay hidden", () => {
  const known = liveServiceErrorMessage({ code: "rate_limit_exceeded", message: "PRIVATE_MISSION_AND_KEY" });
  assert.match(known, /OpenAI istek sınırına ulaşıldı/);
  assert.match(known, /Hata kodu: rate_limit_exceeded/);
  assert.doesNotMatch(known, /PRIVATE_MISSION_AND_KEY/);
  const unknown = liveServiceErrorMessage({ code: "future_service_error", message: "PRIVATE_MISSION" });
  assert.match(unknown, /GPT-Live hizmeti bir hata bildirdi/);
  assert.match(unknown, /future_service_error/);
  assert.doesNotMatch(unknown, /PRIVATE_MISSION/);
  const malformed = liveServiceErrorMessage({ code: "sk-secret-private-key", message: "PRIVATE_MISSION" });
  assert.doesNotMatch(malformed, /sk-secret|PRIVATE_MISSION/);
});
