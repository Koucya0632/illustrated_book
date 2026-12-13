import test from "node:test";
import assert from "node:assert/strict";
import postgres from "postgres";
import { readMembershipAccessInTransaction } from "../lib/atlas/entitlement";
import { canStudyCard } from "../lib/study-membership";

const url = process.env.AU_TEST_DATABASE_URL;
test("scoped membership reads actual entitlement and credits policy in one transaction", { skip: !url }, async () => {
  const address = new URL(url!);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(address.hostname));
  assert.equal(address.pathname, "/tuji_au_test");
  const db = postgres(url!, { max: 1 });
  const writer = postgres(url!, { max: 1 });
  const schema = `scoped_membership_${process.pid}_${Date.now()}`;
  const user = "00000000-0000-4000-8000-000000000001";
  const previousPolicy = process.env.MEMBERSHIP_POLICY;
  process.env.MEMBERSHIP_POLICY = "v2";
  try {
    await db.unsafe(`CREATE SCHEMA ${schema}`);
    await db.unsafe(`SET search_path TO ${schema}`);
    await writer.unsafe(`SET search_path TO ${schema}`);
    await db.unsafe(`CREATE TABLE user_entitlements(user_id uuid PRIMARY KEY,tier text,expires_at timestamptz);
      CREATE TABLE user_entitlement_grants(user_id uuid,expires_at timestamptz,revoked_at timestamptz);
      CREATE TABLE user_lifetime_entitlements(user_id uuid,revoked_at timestamptz);
      CREATE TABLE credit_user_policies(user_id uuid,environment text,billing_mode text);`);
    const read = () => db.begin(async tx => {
      await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
      return readMembershipAccessInTransaction(tx, user);
    });
    const free = await read();
    assert.equal(free.tier, "free");
    assert.equal(canStudyCard(free, { source: "public", category: "transportation" }), false);
    assert.equal(canStudyCard(free, { source: "public", category: "campus" }), true);
    await db`INSERT INTO user_entitlements VALUES (${user}::uuid,'pro',now()+interval '1 day')`;
    assert.equal((await read()).tier, "pro");
    const during = await db.begin(async tx => {
      await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
      const before = await readMembershipAccessInTransaction(tx, user);
      await writer`UPDATE user_entitlements SET expires_at=now()-interval '1 day' WHERE user_id=${user}::uuid`;
      const after = await readMembershipAccessInTransaction(tx, user);
      return { before, after };
    });
    assert.equal(during.before.tier, "pro");
    assert.equal(during.after.tier, "pro");
    assert.equal((await read()).tier, "free");
    await db`UPDATE user_entitlements SET expires_at=now()+interval '1 day' WHERE user_id=${user}::uuid`;
    await db`INSERT INTO credit_user_policies VALUES (${user}::uuid,'production','credits')`;
    assert.equal((await read()).tier, "free"); // credits billing does not inherit legacy Pro
    await db`INSERT INTO user_lifetime_entitlements VALUES (${user}::uuid,NULL)`;
    assert.equal((await read()).tier, "lifetime");
    await db`UPDATE user_lifetime_entitlements SET revoked_at=now() WHERE user_id=${user}::uuid`;
    assert.equal((await read()).tier, "free");
  } finally {
    if (previousPolicy === undefined) delete process.env.MEMBERSHIP_POLICY; else process.env.MEMBERSHIP_POLICY = previousPolicy;
    await db.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
    await writer.end();
  }
});
