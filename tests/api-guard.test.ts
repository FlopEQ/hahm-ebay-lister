import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
let guard: typeof import("@/lib/api-guard").guardApiRequest;
const request = (route: string, secret = "test-secret") => new NextRequest(`http://localhost${route}`, {
  headers: { "x-app-secret": secret, "x-forwarded-for": "198.51.100.20" },
});
beforeEach(async () => {
  vi.resetModules(); vi.stubEnv("APP_SECRET", "test-secret");
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-02T12:00:00Z"));
  guard = (await import("@/lib/api-guard")).guardApiRequest;
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("authenticated batch request limits", () => {
  it("allows a photo-heavy batch above forty requests and isolates workspace, uploads and publishing", () => {
    const upload = request("/api/ebay/upload-photos");
    for (let n = 0; n < 600; n++) expect(guard(upload)).toBeNull();
    expect(guard(upload)?.status).toBe(429);
    for (let n = 0; n < 150; n++) expect(guard(request("/api/workspace"))).toBeNull();
    expect(guard(request("/api/ebay/publish"))).toBeNull();
    expect(guard(request("/api/analyze"))).toBeNull();
  });
  it("shares the publishing budget across save modes and reports a bounded retry time", async () => {
    for (let n = 0; n < 120; n++) expect(guard(request(n % 2 ? "/api/ebay/publish" : "/api/ebay/draft"))).toBeNull();
    const response = guard(request("/api/ebay/staged-offers"))!;
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(await response.json()).toMatchObject({ code: "RATE_LIMITED", retryAfterSeconds: 60 });
    vi.advanceTimersByTime(30_000);
    expect(guard(request("/api/ebay/publish"))!.headers.get("retry-after")).toBe("30");
    vi.advanceTimersByTime(30_001);
    expect(guard(request("/api/ebay/publish"))).toBeNull();
  });
  it("never grants high-volume allowances to wrong access codes across endpoint buckets", () => {
    for (let n = 0; n < 40; n++) expect(guard(request(n % 2 ? "/api/workspace" : "/api/ebay/upload-photos", "wrong"))?.status).toBe(401);
    expect(guard(request("/api/ebay/publish", "wrong"))?.status).toBe(429);
    expect(guard(request("/api/ebay/publish"))).toBeNull();
  });
  it("continues to fail closed when a production deployment has no access code", () => {
    vi.stubEnv("APP_SECRET", ""); vi.stubEnv("NODE_ENV", "production");
    expect(guard(request("/api/workspace"))?.status).toBe(503);
  });
});
