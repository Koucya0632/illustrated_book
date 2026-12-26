import assert from "node:assert/strict";
import test from "node:test";
import { eventRateRules, parseAnalyticsEvent } from "../lib/analytics-event";
import { firstRefusal } from "../lib/ratelimit";
import { memoryLimiter } from "./helpers/memory-limiter";

test("valid legacy event keeps the web platform default", () => {
  const result = parseAnalyticsEvent({ type: "view", wordId: "apple", sessionId: "s1" });
  assert.deepEqual(result, {
    ok: true,
    value: {
      type: "view",
      wordId: "apple",
      category: null,
      sessionId: "s1",
      platform: "web",
    },
  });
});

test("oversized analytics dimensions are rejected rather than truncated", () => {
  assert.deepEqual(parseAnalyticsEvent({ type: "view", wordId: "x".repeat(129) }), {
    ok: false,
    error: "invalid wordId",
  });
});

test("unknown event types and platforms are rejected", () => {
  assert.equal(parseAnalyticsEvent({ type: "made_up" }).ok, false);
  assert.deepEqual(parseAnalyticsEvent({ type: "view", platform: "watchos" }), {
    ok: false,
    error: "invalid platform",
  });
});

test("Android foreground launches retain their platform and session", () => {
  const result = parseAnalyticsEvent({ type: "app_open", platform: "android", sessionId: "android-launch-1" });
  assert.deepEqual(result, {
    ok: true,
    value: { type: "app_open", wordId: null, category: null, platform: "android", sessionId: "android-launch-1" },
  });
});

for (const type of [
  "scene_practice_start", "scene_practice_complete",
  "scene_walk_done_shown", "scene_walk_done_tapped", "scene_walk_detail_shown", "scene_walk_detail_tapped",
]) {
  test(`${type} is accepted with the scene id as category`, () => {
    const result = parseAnalyticsEvent({ type, category: "konbini-checkout", platform: "ios", sessionId: "s1" });
    assert.deepEqual(result, {
      ok: true,
      value: { type, wordId: null, category: "konbini-checkout", platform: "ios", sessionId: "s1" },
    });
  });
}

test("one address sending all day does not use up everyone's daily events", async () => {
  const clock = { seconds: 0 };
  const hit = memoryLimiter(clock);
  for (; clock.seconds < 86_000; clock.seconds += 5) {
    for (let i = 0; i < 10; i++) await firstRefusal(eventRateRules("flooder"), hit);
  }
  assert.equal(await firstRefusal(eventRateRules("someone-else"), hit), null);
});
