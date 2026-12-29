import { isClientPlatform } from "./client-platforms";
import type { RateRule } from "./ratelimit";

export const ANALYTICS_EVENT_MAX_BODY_BYTES = 4_096;

export function eventRateRules(ipHash: string): RateRule[] {
  return [
    { bucket: `events:ip:${ipHash}`, windowSeconds: 60, limit: 120, failClosed: true },
    { bucket: `events:ip-day:${ipHash}`, windowSeconds: 86_400, limit: 1_000, failClosed: true },
    { bucket: "events:global", windowSeconds: 86_400, limit: 10_000, failClosed: true },
  ];
}

const VALID_TYPES = new Set([
  "view", "favorite", "pronounce",
  "app_open", "study_start", "study_complete",
  "paywall_view", "share_app", "atlas_capture_open",
  "atlas_publish_submitted", "atlas_publish_withdrawn",
  "atlas_public_item_viewed", "atlas_public_saved",
  "author_profile_viewed",
  // One 場面 practised: opened, and carried to its 完成頁. Going over the missed ones is neither.
  "scene_practice_start", "scene_practice_complete",
  "scene_walk_done_shown", "scene_walk_done_tapped",
  "scene_walk_detail_shown", "scene_walk_detail_tapped",
]);

export interface AnalyticsEventInput {
  type: string;
  wordId: string | null;
  category: string | null;
  sessionId: string | null;
  platform: string;
}

export type AnalyticsEventParseResult =
  | { ok: true; value: AnalyticsEventInput }
  | { ok: false; error: string };

function optionalString(
  value: unknown,
  field: string,
  maxLength: number,
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "string" || value.length > maxLength) {
    return { ok: false, error: `invalid ${field}` };
  }
  return { ok: true, value };
}

export function parseAnalyticsEvent(input: unknown): AnalyticsEventParseResult {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, error: "invalid body" };
  }
  const body = input as Record<string, unknown>;
  if (typeof body.type !== "string" || !VALID_TYPES.has(body.type)) {
    return { ok: false, error: "invalid type" };
  }

  const wordId = optionalString(body.wordId, "wordId", 128);
  if (!wordId.ok) return wordId;
  const category = optionalString(body.category, "category", 64);
  if (!category.ok) return category;
  const sessionId = optionalString(body.sessionId, "sessionId", 128);
  if (!sessionId.ok) return sessionId;
  const platform = body.platform === undefined ? "web" : body.platform;
  if (typeof platform !== "string" || !isClientPlatform(platform)) {
    return { ok: false, error: "invalid platform" };
  }

  return {
    ok: true,
    value: {
      type: body.type,
      wordId: wordId.value,
      category: category.value,
      sessionId: sessionId.value,
      platform,
    },
  };
}
