// How many new avatars one person can upload. Each is checked by a paid
// service, whether it is their own or one of their 合集's, so both draw on the
// same allowance.

import { firstRefusal, type RateResult, type RateRule } from "./ratelimit";

/**
 * Count one upload for `userId`; the refusal when they are over, else null.
 * Fails closed: with the counter down the edit could not be saved either.
 */
export function limitAvatarUpload(
  userId: string,
  hit?: (rule: RateRule) => Promise<RateResult>,
): Promise<RateResult | null> {
  return firstRefusal(
    [
      { bucket: `avatar-upload:user-minute:${userId}`, windowSeconds: 60, limit: 10, failClosed: true },
      { bucket: `avatar-upload:user-day:${userId}`, windowSeconds: 86_400, limit: 50, failClosed: true },
    ],
    hit,
  );
}

/** For an error reply: when to try again, if the refusal says. */
export function retryAfter(error: { retryAfterSeconds?: number }): Record<string, string> {
  return error.retryAfterSeconds ? { "Retry-After": String(error.retryAfterSeconds) } : {};
}
