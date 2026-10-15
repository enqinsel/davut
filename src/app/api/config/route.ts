import "server-only";
import { publicConfig } from "@/lib/server/config";
import { assertLocalRequest, errorResponse, jsonResponse, RequestError } from "@/lib/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    assertLocalRequest(request, false);
    return jsonResponse(publicConfig({
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      DAVUT_LIVE_PRICE_PER_MINUTE_USD: process.env.DAVUT_LIVE_PRICE_PER_MINUTE_USD,
    }));
  } catch (error) {
    if (error instanceof RequestError) return errorResponse(error);
    return errorResponse(new RequestError(500, "CONFIG_UNAVAILABLE", "Yerel sunucu ayarları okunamadı."));
  }
}
