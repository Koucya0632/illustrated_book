// How many cards one person can send for review. A paid service reads each
// card's photo every time it is sent, on its own or with a 合集, so all of them
// draw on the same allowance.
//
// A day's allowance is a member's whole shelf (CREDIT_POLICY.lifetimeAtlasSlots)
// once over; a minute's is about as fast as a 合集 can send its cards.

import { firstRefusal, type RateResult, type RateRule } from "../ratelimit";

/**
 * Count one card for `userId`; the refusal when they are over, else null.
 * Fails closed: with the counter down the submission could not be saved either.
 */
export function limitSubmission(
  userId: string,
  hit?: (rule: RateRule) => Promise<RateResult>,
): Promise<RateResult | null> {
  return firstRefusal(
    [
      { bucket: `atlas-submit:user-minute:${userId}`, windowSeconds: 60, limit: 60, failClosed: true },
      { bucket: `atlas-submit:user-day:${userId}`, windowSeconds: 86_400, limit: 200, failClosed: true },
    ],
    hit,
  );
}

/** The reply to a submission the limit refused; null when it was refused for another reason. */
export function submissionLimitResponse(refused: { reason: string; retryAfterSeconds?: number }): Response | null {
  const headers = { "Cache-Control": "private, no-store" };
  if (refused.reason === "rate_limited") {
    return Response.json(
      { error: "rate_limited", message: "送審的次數太多，請稍後再試。" },
      { status: 429, headers: { ...headers, "Retry-After": String(refused.retryAfterSeconds) } },
    );
  }
  if (refused.reason === "unavailable") {
    return Response.json(
      { error: "moderation_unavailable", message: "目前無法送審，請稍後再試。" },
      { status: 503, headers },
    );
  }
  return null;
}
