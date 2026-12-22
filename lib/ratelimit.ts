// Postgres fixed-window rate limiter. One row per (bucket, window) in
// ratelimit_hits; each hit atomically increments the counter and reports
// whether the caller is still within limit. No Redis — the atlas AI cost
// guards run at low volume, so a single upsert per call is plenty.
//
// Cost guards fail open by default so a limiter outage does not take the main
// product down. Security-sensitive callers opt into failClosed and receive an
// explicit unavailable result instead.

import { createHash } from "crypto";
import { getSql } from "@/lib/db";
import { clientIp } from "@/lib/http/client-ip";

export interface RateRule {
  /** Stable key, e.g. `atlas-ai:user:<uuid>`. */
  bucket: string;
  windowSeconds: number;
  limit: number;
  /** Security-sensitive boundaries may reject when the limiter is unavailable. */
  failClosed?: boolean;
}

export interface RateResult {
  ok: boolean;
  bucket: string;
  count: number;
  limit: number;
  /** Seconds until the current window rolls over. */
  retryAfterSeconds: number;
  /** False when no counter could be recorded. */
  available: boolean;
}

/** Start of the fixed window containing `nowMs`. */
function windowStart(nowMs: number, windowSeconds: number): Date {
  const w = windowSeconds * 1000;
  return new Date(Math.floor(nowMs / w) * w);
}

/**
 * Atomically increment the counter for `rule`'s current window and report
 * whether the caller is still within limit. Counts attempts (increment-before),
 * which is the correct semantics for a cost guard — a blocked or failed call
 * still consumes its slot.
 */
export async function hitRateLimit(rule: RateRule): Promise<RateResult> {
  const now = Date.now();
  const start = windowStart(now, rule.windowSeconds);
  const retryAfterSeconds = Math.max(
    1,
    Math.ceil((start.getTime() + rule.windowSeconds * 1000 - now) / 1000),
  );
  const base: RateResult = {
    ok: !rule.failClosed,
    bucket: rule.bucket,
    count: 0,
    limit: rule.limit,
    retryAfterSeconds,
    available: false,
  };

  const sql = getSql();
  if (!sql) return base;

  try {
    const rows = await sql<{ count: number }[]>`
      INSERT INTO ratelimit_hits (bucket, window_start, count)
      VALUES (${rule.bucket}, ${start}, 1)
      ON CONFLICT (bucket, window_start)
      DO UPDATE SET count = ratelimit_hits.count + 1
      RETURNING count
    `;
    const count = rows[0]?.count ?? 1;
    return { ...base, ok: count <= rule.limit, count, available: true };
  } catch (err) {
    console.warn(`[ratelimit] hit failed (${rule.failClosed ? "closed" : "open"})`, err);
    return base;
  }
}

/**
 * Hit `rules` in order and return the first that refuses, or null. Put a caller's own
 * limit before a shared one: a caller over its own limit then uses none of the shared one.
 */
export async function firstRefusal(
  rules: RateRule[],
  hit: (rule: RateRule) => Promise<RateResult> = hitRateLimit,
): Promise<RateResult | null> {
  for (const rule of rules) {
    const rate = await hit(rule);
    if (!rate.ok) return rate;
  }
  return null;
}

/** Short, non-reversible hash of the client IP for per-IP buckets. */
export function clientIpHash(req: Request): string {
  return createHash("sha256").update(clientIp(req)).digest("hex").slice(0, 16);
}

/** Drop counter rows for windows that have long since rolled over. */
export async function cleanupOldRateLimitHits(olderThanDays = 2): Promise<number> {
  const sql = getSql();
  if (!sql) return 0;
  const res = await sql`
    DELETE FROM ratelimit_hits
    WHERE window_start < now() - make_interval(days => ${olderThanDays})
  `;
  return res.count ?? 0;
}
