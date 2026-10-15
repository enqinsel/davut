import "server-only";
import { createLiveSession } from "@/lib/server/live-session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return createLiveSession(request, { apiKey: process.env.OPENAI_API_KEY });
}
