// How many cards one person can send for review (lib/atlas/submission-limit.ts),
// and what a 合集 does when its author runs out half way through its cards.
// The lifecycle's side of it, against real PostgreSQL, is in
// tests/atlas-publication-postgres.test.ts.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { submitMembers } from "../lib/atlas/collection-membership";
import { limitSubmission, submissionLimitResponse } from "../lib/atlas/submission-limit";
import { memoryLimiter } from "./helpers/memory-limiter";

test("a person can send sixty cards a minute, whatever anyone else sends", async () => {
  const clock = { seconds: 0 };
  const hit = memoryLimiter(clock);
  for (let i = 0; i < 60; i++) assert.equal(await limitSubmission("mika", hit), null);
  clock.seconds = 20;
  assert.equal((await limitSubmission("mika", hit))?.retryAfterSeconds, 40);
  assert.equal(await limitSubmission("ren", hit), null);
  clock.seconds = 60;
  assert.equal(await limitSubmission("mika", hit), null);
});

test("a person can send two hundred cards a day, and again the next day", async () => {
  const clock = { seconds: 0 };
  const hit = memoryLimiter(clock);
  for (let i = 0; i < 200; i++) {
    clock.seconds = i * 60;
    assert.equal(await limitSubmission("mika", hit), null);
  }
  clock.seconds = 80_000;
  assert.equal((await limitSubmission("mika", hit))?.retryAfterSeconds, 6_400);
  clock.seconds = 86_400;
  assert.equal(await limitSubmission("mika", hit), null);
});

test("a submission that cannot be counted is refused, whichever window is broken", async () => {
  for (const broken of [60, 86_400]) {
    const count = memoryLimiter();
    const refused = await limitSubmission("mika", async (rule) => rule.windowSeconds !== broken ? count(rule) : {
      ok: !rule.failClosed, bucket: rule.bucket, count: 0, limit: rule.limit, retryAfterSeconds: 60, available: false,
    });
    assert.equal(refused?.available, false, String(broken));
  }
});

test("the author is told when to try again, or that review is unavailable", async () => {
  const over = submissionLimitResponse({ reason: "rate_limited", retryAfterSeconds: 40 });
  assert.equal(over?.status, 429);
  assert.equal(over?.headers.get("Retry-After"), "40");
  assert.equal(over?.headers.get("Cache-Control"), "private, no-store");
  const said = await over!.json();
  assert.equal(said.error, "rate_limited");
  assert.ok(said.message);

  const down = submissionLimitResponse({ reason: "unavailable" });
  assert.equal(down?.status, 503);
  assert.equal(down?.headers.get("Retry-After"), null);
  assert.equal((await down!.json()).error, "moderation_unavailable");

  for (const reason of ["not_found", "not_allowed", "restricted"]) {
    assert.equal(submissionLimitResponse({ reason }), null, reason);
  }
});

const member = (id: string, review_status = "draft", eligible = true) => ({ id, review_status, eligible });
const cleared = { ok: true as const, reviewStatus: "approved" };

test("a 合集 sends its cards one by one and names the ones that did not clear", async () => {
  const sent: string[] = [];
  const result = await submitMembers(
    [
      member("clean"), member("risky"), member("gone"), member("cleared-before", "approved"),
      member("deleted-photo", "draft", false), member("turned-down", "rejected"), member("taken-down", "takedown"),
      member("waiting", "pending_review"), member("being-read", "pending_auto"), member("old-queue", "pending"),
      member("taken-back", "withdrawn"),
    ],
    async (id) => {
      sent.push(id);
      if (id === "risky") return { ok: true, reviewStatus: "pending_review" };
      return id === "gone" ? { ok: false, reason: "not_found" } : cleared;
    },
  );
  assert.deepEqual(sent, ["clean", "risky", "gone", "taken-back"]);
  assert.deepEqual(result, {
    ok: true,
    problemItemIds: ["risky", "gone", "deleted-photo", "turned-down", "taken-down", "waiting", "being-read", "old-queue"],
  });
});

test("a 合集 stops at the first card that is over the limit", async () => {
  for (const refusal of [
    { ok: false as const, reason: "rate_limited", retryAfterSeconds: 40 },
    { ok: false as const, reason: "unavailable" },
  ]) {
    const sent: string[] = [];
    const result = await submitMembers([member("a"), member("b"), member("c")], async (id) => {
      sent.push(id);
      return id === "b" ? refusal : cleared;
    });
    assert.deepEqual(sent, ["a", "b"]);
    assert.deepEqual(result, refusal);
  }
});

for (const route of ["app/api/atlas/items/[id]/publish/route.ts", "app/api/atlas/collections/[id]/publish/route.ts"]) {
  test(`${route} says so when its author is over the limit`, () => {
    assert.match(readFileSync(new URL(`../${route}`, import.meta.url), "utf8"), /submissionLimitResponse\(\w+\)/);
  });
}
