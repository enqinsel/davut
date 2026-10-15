import { publicConfig } from "../server/config";
import { normalizeTurkishPhone } from "../validation";
import { PHONE_LIMIT_MINUTES, type PhoneConfiguration } from "./types";

export interface PhoneServerConfig {
  twilioRecordingPricePerMinuteUsd?: number | null;
  accountSid: string;
  authToken: string;
  fromNumber: string;
  openAiKey: string;
  publicBaseUrl: string;
  allowedNumbers: string[];
  openAiPricePerMinuteUsd: number | null;
  twilioVoicePricePerMinuteUsd: number | null;
  twilioMediaPricePerMinuteUsd: number | null;
  missing: string[];
}

function rate(value: string | undefined): number | null {
  if (!value?.trim()) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= 100 ? number : null;
}

export function readPhoneAllowlist(value: string | undefined) {
  const entries = (value ?? "").split(",").map(normalizeTurkishPhone).filter(Boolean);
  const allowedNumbers = [...new Set(entries.filter((number) => /^\+905\d{9}$/.test(number)))];
  const valid = allowedNumbers.length > 0 && entries.length <= 10 && entries.every((number) => /^\+905\d{9}$/.test(number));
  return { allowedNumbers, valid };
}

export function readPhoneConfig(environment: Record<string, string | undefined>): PhoneServerConfig {
  const missing: string[] = [];
  const accountSid = environment.TWILIO_ACCOUNT_SID?.trim() ?? "";
  const authToken = environment.TWILIO_AUTH_TOKEN?.trim() ?? "";
  const fromNumber = environment.TWILIO_PHONE_NUMBER?.trim() ?? "";
  const openAiKey = environment.OPENAI_API_KEY?.trim() ?? "";
  if (!/^AC[0-9a-f]{32}$/i.test(accountSid)) missing.push("TWILIO_ACCOUNT_SID");
  if (!/^[0-9a-f]{32}$/i.test(authToken)) missing.push("TWILIO_AUTH_TOKEN");
  if (!/^\+[1-9]\d{6,14}$/.test(fromNumber)) missing.push("TWILIO_PHONE_NUMBER");
  if (!openAiKey || openAiKey === "your-openai-api-key") missing.push("OPENAI_API_KEY");
  let publicBaseUrl = "";
  try {
    const url = new URL(environment.PUBLIC_MEDIA_BASE_URL?.trim() ?? "");
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "") || url.port || url.hostname === "your-domain.ngrok.app" || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname) || /(?:^|\.)(?:localhost|local|internal|test|invalid)$/i.test(url.hostname)) throw new Error();
    publicBaseUrl = url.origin;
  } catch { missing.push("PUBLIC_MEDIA_BASE_URL"); }
  const { allowedNumbers, valid } = readPhoneAllowlist(environment.TWILIO_ALLOWED_NUMBERS);
  // A malformed entry disables dialing instead of silently broadening the list.
  if (!valid) missing.push("TWILIO_ALLOWED_NUMBERS");
  return {
    accountSid, authToken, fromNumber, openAiKey, publicBaseUrl, allowedNumbers, missing,
    twilioRecordingPricePerMinuteUsd: rate(environment.TWILIO_RECORDING_PRICE_PER_MINUTE_USD),
    openAiPricePerMinuteUsd: publicConfig(environment).pricePerMinuteUsd,
    twilioVoicePricePerMinuteUsd: rate(environment.TWILIO_VOICE_PRICE_PER_MINUTE_USD),
    twilioMediaPricePerMinuteUsd: rate(environment.TWILIO_MEDIA_PRICE_PER_MINUTE_USD),
  };
}

/** Explicit allowlist: credentials and the public webhook URL never enter the panel. */
export function phonePublicConfig(config: PhoneServerConfig, bridgeAvailable = true): PhoneConfiguration {
  return {
    ready: bridgeAvailable && config.missing.length === 0, bridgeAvailable,
    missing: [...config.missing], allowedNumbers: [...config.allowedNumbers],
    fromNumber: /^\+[1-9]\d{6,14}$/.test(config.fromNumber) ? config.fromNumber : null,
    limitMinutes: PHONE_LIMIT_MINUTES,
    twilioRecordingPricePerMinuteUsd: config.twilioRecordingPricePerMinuteUsd ?? null,
    openAiPricePerMinuteUsd: config.openAiPricePerMinuteUsd,
    twilioVoicePricePerMinuteUsd: config.twilioVoicePricePerMinuteUsd,
    twilioMediaPricePerMinuteUsd: config.twilioMediaPricePerMinuteUsd,
  };
}
