import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";

/**
 * Access guard for the AI-powered API routes.
 *
 * These routes spend real money (AI API calls) on every request, so a
 * public deployment must not leave them open. Set APP_SECRET in your
 * environment and the app will ask for the access code once per device
 * (it's remembered in the browser afterwards).
 *
 * If APP_SECRET is unset the guard allows everything in local development,
 * but FAILS CLOSED in production (NODE_ENV=production or VERCEL_ENV=production):
 * every guarded route returns 503 until the variable is configured. A forgotten
 * secret must never silently expose money-spending endpoints.
 */

const RATE_LIMIT_WINDOW_MS = 60_000;
// Anonymous attempts share a deliberately small budget. Authenticated work uses
// independent budgets so photo-heavy batches cannot exhaust the save allowance.
const RATE_LIMIT_MAX_REQUESTS = 40;

// Per-serverless-instance limiter. Not a global guarantee (each warm lambda
// has its own map), but it blunts burst abuse at zero infra cost.
const hits = new Map<string, number[]>();

function timingSafeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function clientIp(req: NextRequest): string {
  return (
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip") ||
    "unknown"
  );
}

interface RateOptions { bucket: string; maxRequests: number }

function retryAfter(ip: string, maxRequests = RATE_LIMIT_MAX_REQUESTS): number | null {
  const now = Date.now();
  const windowStart = now - RATE_LIMIT_WINDOW_MS;
  const recent = (hits.get(ip) ?? []).filter((t) => t > windowStart);
  if (recent.length >= maxRequests) {
    hits.set(ip, recent);
    return Math.max(1, Math.ceil((recent[0] + RATE_LIMIT_WINDOW_MS - now) / 1000));
  }
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear(); // bound memory under address-spray
  return null;
}

function authenticatedRateOptions(req: NextRequest): RateOptions {
  const pathname = req.nextUrl.pathname;
  if (pathname === "/api/workspace") return { bucket: "workspace", maxRequests: 600 };
  if (pathname === "/api/photo-assets" || pathname === "/api/ebay/upload-photos")
    return { bucket: pathname === "/api/photo-assets" ? "photo-assets" : "ebay-photos", maxRequests: 600 };
  if (["/api/ebay/publish", "/api/ebay/draft", "/api/ebay/staged-offers"].includes(pathname))
    return { bucket: "ebay-publishing", maxRequests: 120 };
  if (["/api/analyze", "/api/sort", "/api/merge-check"].includes(pathname))
    return { bucket: "ai", maxRequests: 120 };
  return { bucket: "account", maxRequests: 120 };
}

/**
 * Rate limiting only — for routes that must stay reachable without the access
 * code (the eBay OAuth callback, the status probe) but shouldn't be hammered.
 */
export function rateLimitRequest(req: NextRequest, options?: RateOptions): NextResponse | null {
  const key = options ? `${options.bucket}:${clientIp(req)}` : `public:${clientIp(req)}`;
  const seconds = retryAfter(key, options?.maxRequests);
  if (seconds !== null) {
    return NextResponse.json(
      { ok: false, code: "RATE_LIMITED", retryAfterSeconds: seconds,
        error: `Too many requests — wait ${seconds} seconds, then retry the unfinished step.` },
      { status: 429, headers: { "Retry-After": String(seconds) } }
    );
  }
  return null;
}

/**
 * Returns an error response when the request isn't allowed, or null to proceed.
 */
export function guardApiRequest(req: NextRequest, options?: RateOptions): NextResponse | null {
  const secret = process.env.APP_SECRET;
  if (!secret) {
    // Fail closed in production — never run a deployed app without an access code.
    if (process.env.NODE_ENV === "production" || process.env.VERCEL_ENV === "production") {
      return NextResponse.json(
        {
          ok: false,
          error:
            "This deployment has no APP_SECRET configured. Set it in Vercel → Settings → Environment Variables, then redeploy.",
        },
        { status: 503 }
      );
    }
    // Local development still has bounded independent work budgets.
    const rate = options ?? authenticatedRateOptions(req);
    return rateLimitRequest(req, { ...rate, bucket: `authenticated:${rate.bucket}` });
  }

  const provided = req.headers.get("x-app-secret") ?? "";
  if (!provided || !timingSafeEqual(provided, secret)) {
    const deniedLimit = rateLimitRequest(req, { bucket: "unauthorized", maxRequests: RATE_LIMIT_MAX_REQUESTS });
    if (deniedLimit) return deniedLimit;
    return NextResponse.json(
      { ok: false, code: "ACCESS_CODE_REQUIRED", error: "Access code required." },
      { status: 401 }
    );
  }

  const rate = options ?? authenticatedRateOptions(req);
  return rateLimitRequest(req, { ...rate, bucket: `authenticated:${rate.bucket}` });
}

/** Log the real error server-side; return only a safe message to the client. */
export function safeErrorResponse(
  context: string,
  e: unknown,
  fallback: string
): NextResponse {
  console.error(`[${context}]`, e);
  return NextResponse.json({ ok: false, error: fallback }, { status: 500 });
}
