import type { RateResult, RateRule } from "../../lib/ratelimit";

/** hitRateLimit's fixed-window counting, in memory. `clock.seconds` moves time forward. */
export function memoryLimiter(clock = { seconds: 0 }) {
  const counts = new Map<string, number>();
  return async (rule: RateRule): Promise<RateResult> => {
    const key = `${rule.bucket}@${Math.floor(clock.seconds / rule.windowSeconds)}`;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return {
      ok: count <= rule.limit, bucket: rule.bucket, count, limit: rule.limit,
      retryAfterSeconds: rule.windowSeconds - (clock.seconds % rule.windowSeconds), available: true,
    };
  };
}
