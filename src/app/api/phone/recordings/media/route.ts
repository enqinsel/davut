import "server-only";
import { recordingMediaRoute } from "@/lib/phone/recording-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request) { return recordingMediaRoute(request); }
export async function HEAD(request: Request) { return recordingMediaRoute(request); }
