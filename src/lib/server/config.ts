import { LIVE_MODEL } from "./live-session";

export const PRICING_SOURCE = "https://developers.openai.com/api/docs/models/gpt-live-1";
export const PRICING_VERIFIED_AT = "2026-10-13";
export const DEFAULT_PRICE_PER_MINUTE_USD = 0.05;

export function publicConfig(environment: { OPENAI_API_KEY?: string; DAVUT_LIVE_PRICE_PER_MINUTE_USD?: string }) {
  const override = environment.DAVUT_LIVE_PRICE_PER_MINUTE_USD?.trim();
  const parsed = override ? Number(override) : DEFAULT_PRICE_PER_MINUTE_USD;
  const pricePerMinuteUsd = Number.isFinite(parsed) && parsed >= 0 && parsed <= 100 ? parsed : null;
  const key = environment.OPENAI_API_KEY?.trim();
  return {
    apiKeyConfigured: Boolean(key && key !== "your-openai-api-key"),
    model: LIVE_MODEL,
    pricePerMinuteUsd,
    pricingSource: PRICING_SOURCE,
    pricingVerifiedAt: override ? null : PRICING_VERIFIED_AT,
  };
}
