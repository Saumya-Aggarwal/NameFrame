import { createHash, timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { processQueueTick } from "@/lib/delivery/service";

export const dynamic = "force-dynamic";
// Processing stops by itself before this limit.
export const maxDuration = 300;

const MAX_EVENTS_PER_RUN = 25;

function matches(value: string | null, secret: string) {
  if (!value) return false;
  const digest = (text: string) => createHash("sha256").update(text).digest();
  return timingSafeEqual(digest(value), digest(secret));
}

function authorized(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  // Vercel Cron sends the Authorization header, other callers may use x-cron-secret.
  return (
    matches(req.headers.get("authorization"), `Bearer ${secret}`) ||
    matches(req.headers.get("x-cron-secret"), secret)
  );
}

async function handle(maxEventsPerTick: number) {
  try {
    const result = await processQueueTick({ maxEventsPerTick });

    return NextResponse.json({
      success: true,
      processedEvents: result.processedEvents,
      processedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error("[cron/delivery] failed", {
      error: error instanceof Error ? error.message : "Unknown error",
    });
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : "Cron processing failed",
      },
      { status: 500 }
    );
  }
}

function unauthorized() {
  return NextResponse.json({ success: false, error: "Unauthorized cron call" }, { status: 401 });
}

// Vercel Cron calls this with GET, on the schedule in vercel.json.
export async function GET(req: Request) {
  if (!authorized(req)) return unauthorized();
  return handle(MAX_EVENTS_PER_RUN);
}

export async function POST(req: Request) {
  if (!authorized(req)) return unauthorized();
  const body = await req.json().catch(() => ({}));
  const limitEvents =
    typeof body?.limitEvents === "number" && body.limitEvents > 0 ? body.limitEvents : 1;
  return handle(Math.min(limitEvents, MAX_EVENTS_PER_RUN));
}
