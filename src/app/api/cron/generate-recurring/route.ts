import { NextRequest, NextResponse, after } from "next/server";
import {
  formatGenerationMessage,
  generateRecurringOrders,
  getVancouverDeliveryDateInfo,
  isVancouverSixAmWindow,
} from "@/lib/cron";

export const dynamic = "force-dynamic";
// Spoke caps writes at 5 req/s, so large dispatch batches are slow by design.
// The in-code time budget stops each run before this platform limit, and the
// route chains continuation invocations until every profile is processed.
export const maxDuration = 300;

// One leg's processing budget — safely inside maxDuration.
const LEG_TIME_BUDGET_MS = 280_000;
// Hard cap on chained continuations (leg 0 + 5 continuations ≈ 28 minutes of
// processing). Guarantees termination even if runs keep reporting work.
const MAX_CONTINUATIONS = 5;

function parseContinuation(value: string | null) {
  if (!value) return 0;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) return 0;
  return Math.min(parsed, MAX_CONTINUATIONS);
}

// The continuation carries a server credential. Only use a configured server
// origin, and never derive the destination from incoming headers or the URL.
function continuationUrl(attempt: number): URL | null {
  if (attempt >= MAX_CONTINUATIONS) return null;
  const configured = process.env.AUTH_URL?.trim();
  const productionHost =
    process.env.VERCEL_ENV === "production" ? process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim() : undefined;
  if (!configured && !productionHost) return null;
  try {
    const base = new URL(configured || "https://" + productionHost);
    if (
      base.protocol !== "https:" ||
      base.username ||
      base.password ||
      base.pathname !== "/" ||
      base.search ||
      base.hash
    )
      return null;
    const url = new URL("/api/cron/generate-recurring", base);
    url.searchParams.set("continuation", String(attempt + 1));
    return url;
  } catch {
    return null;
  }
}

export async function GET(req: NextRequest) {
  const authHeader = req.headers.get("authorization");
  const cronSecret = process.env.CRON_SECRET;

  if (!cronSecret) {
    return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 500 });
  }

  if (authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const attempt = parseContinuation(req.nextUrl.searchParams.get("continuation"));
  const now = new Date();
  const deliveryDate = getVancouverDeliveryDateInfo(now);

  // Continuation legs bypass the window check — a chain started at 6 AM must
  // not die because a later leg lands after 6:59.
  if (attempt === 0 && !isVancouverSixAmWindow(now)) {
    return NextResponse.json({
      skipped: true,
      reason: "Outside the 6 AM America/Vancouver generation window",
      dateKey: deliveryDate.dateKey,
    });
  }

  const kickUrl = continuationUrl(attempt);
  const result = await generateRecurringOrders(now, {
    timeBudgetMs: LEG_TIME_BUDGET_MS,
    // Stalled-dispatch alerts fire at most once per day, on the first leg.
    runStallWatchdog: attempt === 0,
    autoContinuing: !!kickUrl,
    // Staff get one heads-up on the first incomplete leg and one more if the
    // chain exhausts; middle legs stay silent.
    notifyOnIncomplete: attempt === 0 || !kickUrl,
  });

  if (result.unprocessed > 0 && kickUrl) {
    // Kick the next leg after this response is sent. The short abort only
    // closes our side of the connection — once the request reaches the
    // deployment, the continuation invocation runs to completion on its own.
    after(async () => {
      console.log(
        `[CRON] Starting continuation ${attempt + 1} for ${result.unprocessed} remaining profile(s)`,
      );
      try {
        const continuation = await fetch(kickUrl, {
          headers: { authorization: `Bearer ${cronSecret}` },
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(3000),
        });
        if (!continuation.ok) throw Error("Continuation not accepted");
      } catch (err) {
        // TimeoutError is the expected path (we abort our side on purpose).
        if (!(err instanceof Error && err.name === "TimeoutError")) {
          console.error(
            "[CRON] Failed to start continuation run",
            err instanceof Error ? err.name : "RequestError",
          );
        }
      }
    });
  }

  return NextResponse.json({
    success: !(result.failed || result.misconfigured || result.unprocessed),
    continuation: attempt,
    ...result,
    message: formatGenerationMessage(result),
  });
}
