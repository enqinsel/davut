import "server-only";
import { recordingRoute } from "@/lib/phone/recording-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request) { return recordingRoute(request); }
export async function POST(request: Request) { return recordingRoute(request); }
