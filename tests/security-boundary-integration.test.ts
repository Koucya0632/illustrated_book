import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { createAdminLoginHandler } from "../lib/admin-login";
import { eventRateRules } from "../lib/analytics-event";
import { firstRefusal, type RateResult, type RateRule } from "../lib/ratelimit";
import { memoryLimiter } from "./helpers/memory-limiter";

// This assertion reaches into the sibling iOS checkout, which exists on a developer
// machine and does not exist on CI, where only this repository is cloned. It passed for
// as long as it did because nothing but a developer had ever run it.
const IOS_STOREKIT = new URL("../../tuji-ios/Tuji/Core/Billing/StoreKitService.swift", import.meta.url);

test("billing writers persist ordering and account-binding fields", (t) => {
  const entitlement = readFileSync(new URL("../lib/atlas/entitlement.ts", import.meta.url), "utf8");
  assert.match(entitlement, /pg_advisory_xact_lock/);
  assert.match(entitlement, /decideStoreKitState/);
  assert.match(entitlement, /decideStoreKitBinding/);
  assert.match(entitlement, /storekit_signed_at/);

  if (existsSync(IOS_STOREKIT)) {
    const purchase = readFileSync(IOS_STOREKIT, "utf8");
    assert.match(purchase, /product\.purchase\(options: \[\.appAccountToken\(user\.id\)\]\)/);
  } else {
    t.diagnostic("sibling tuji-ios checkout absent; skipped the StoreKit half of this boundary");
  }

  const answerRoute = readFileSync(
    new URL("../app/api/study/answer/route.ts", import.meta.url),
    "utf8",
  );
  assert.match(answerRoute, /studyAnswerOwnerMatches\(body\.ownerUserId, userId\)/);
});

test("anonymous writes and admin login are refused while the rate limiter is down", async () => {
  process.env.ADMIN_PASSWORD = "right";
  const down = async (rule: RateRule): Promise<RateResult> =>
    ({ ok: !rule.failClosed, bucket: rule.bucket, count: 0, limit: rule.limit, retryAfterSeconds: 1, available: false });
  const login = await createAdminLoginHandler({ rateLimit: down })(
    new NextRequest("http://localhost/api/auth/login", { method: "POST", body: JSON.stringify({ password: "right" }) }),
  );
  assert.equal(login.status, 503);
  assert.equal((await firstRefusal(eventRateRules("someone"), down))?.available, false);
});

test("anonymous writes and admin login cap the request body", async () => {
  process.env.ADMIN_PASSWORD = "right";
  const login = await createAdminLoginHandler({ rateLimit: memoryLimiter() })(
    new NextRequest("http://localhost/api/auth/login", { method: "POST", body: JSON.stringify({ password: "x".repeat(2_000) }) }),
  );
  assert.equal(login.status, 413);
  const events = readFileSync(new URL("../app/api/events/route.ts", import.meta.url), "utf8");
  assert.match(events, /readLimitedJson/);
});

test("database schema enforces analytics field ceilings", () => {
  const migration = readFileSync(new URL("../scripts/migrate.ts", import.meta.url), "utf8");
  assert.match(migration, /events_payload_lengths_chk/);
  assert.match(migration, /char_length\(coalesce\(session_id, ''\)\) <= 128/);
});
