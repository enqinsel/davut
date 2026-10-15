import "server-only";
import { phoneRoute } from "@/lib/phone/proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request) { return phoneRoute(request); }
export async function POST(request: Request) { return phoneRoute(request); }
