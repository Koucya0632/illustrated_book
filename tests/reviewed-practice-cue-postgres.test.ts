import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import postgres from "postgres";
import { withReviewedPracticeCueSnapshot, withReviewedPracticeCuesSnapshot, type ReviewedCueInput } from "../lib/reviewed-practice-cue";

const url = process.env.AU_TEST_DATABASE_URL;
test("reviewed cue versions follow the subject scope and exact snapshot, and revocation is irreversible", { skip: !url }, async () => {
  const address = new URL(url!);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(address.hostname));
  assert.equal(address.pathname, "/tuji_au_test");
  const db = postgres(url!, { max: 1 });
  const writer = postgres(url!, { max: 1 });
  const schema = `reviewed_cue_${process.pid}_${Date.now()}`;
  const subjectId = "00000000-0000-4000-8000-000000000001";
  const otherSubject = "00000000-0000-4000-8000-000000000002";
  const scopeRevision = "10000000-0000-4000-8000-000000000001";
  const version = "20000000-0000-4000-8000-000000000001";
  const hash = (character: string) => character.repeat(64);
  const input: ReviewedCueInput = { subjectId, scopeRevision, destination: "japan", learning: "zh-en", ui: "en", wordId: "sample-word", candidateSha256: hash("a"), answerSetSha256: hash("b"), choicePoolSha256: hash("c") };
  const previousPolicy = process.env.MEMBERSHIP_POLICY;
  process.env.MEMBERSHIP_POLICY = "v2";
  try {
    await db.unsafe(`CREATE SCHEMA ${schema}`);
    await db.unsafe(`SET search_path TO ${schema}`);
    await writer.unsafe(`SET search_path TO ${schema}`);
    await db.unsafe(`CREATE TABLE words(id text PRIMARY KEY,category text,status text,deleted_at timestamptz);
      CREATE TABLE user_atlas_scope_settings(user_id uuid PRIMARY KEY, destination text, learning_direction text, revision uuid NOT NULL);
      CREATE TABLE user_entitlements(user_id uuid PRIMARY KEY,tier text,expires_at timestamptz);
      CREATE TABLE user_entitlement_grants(user_id uuid,expires_at timestamptz,revoked_at timestamptz);
      CREATE TABLE user_lifetime_entitlements(user_id uuid,revoked_at timestamptz);
      CREATE TABLE credit_user_policies(user_id uuid,environment text,billing_mode text);`);
    await db.unsafe(readFileSync(new URL("../scripts/migrations/20261213_reviewed_practice_cues.sql", import.meta.url), "utf8"));
    await db`INSERT INTO words VALUES ('sample-word','campus','published',NULL)`;
    await db`INSERT INTO user_atlas_scope_settings VALUES (${subjectId}::uuid, 'japan', 'zh-en', ${scopeRevision}::uuid)`;
    const insert = async (i: ReviewedCueInput, id: string) => db`INSERT INTO atlas_reviewed_practice_cues
      (revision,word_id,destination,learning_direction,ui_language,cue,candidate_sha256,answer_set_sha256,choice_pool_sha256,review_artifact_sha256,reviewed_by,reviewed_at)
      VALUES (${id}::uuid,${i.wordId},${i.destination},${i.learning},${i.ui},'synthetic reviewed cue',${i.candidateSha256},${i.answerSetSha256},${i.choicePoolSha256},${hash("d")},'fixture reviewer',now())`;
    const read = async (i: ReviewedCueInput) => (await withReviewedPracticeCueSnapshot(db, i.subjectId, async tx => {
      const [settings] = await tx`SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only`;
      assert.deepEqual({ ...settings }, { isolation: "repeatable read", read_only: "on" });
      return { input: i, value: null };
    })).reviewedCue;
    await insert(input, version);
    assert.deepEqual(await read(input), { revision: version, cue: "synthetic reviewed cue" });
    // Distinct independently reviewed pools for free/member accounts can
    // coexist; an identical active content/pool review cannot be duplicated.
    const otherPool = { ...input, choicePoolSha256: hash("e") };
    await insert(otherPool, "20000000-0000-4000-8000-000000000098");
    assert.equal((await read(otherPool)).revision, "20000000-0000-4000-8000-000000000098");
    await assert.rejects(() => insert(input, "20000000-0000-4000-8000-000000000097"), /duplicate key/);
    const otherWord = { ...input, wordId: "second-word" };
    const batch = (inputs: ReviewedCueInput[]) => withReviewedPracticeCuesSnapshot(db, subjectId, async () => ({ inputs, value: null }));
    await assert.rejects(() => batch([input, otherWord]), /unavailable/);
    await db`INSERT INTO words VALUES ('second-word','campus','published',NULL)`;
    await assert.rejects(() => batch([input, otherWord]), /unavailable/);
    await insert(otherWord, "20000000-0000-4000-8000-000000000099");
    assert.deepEqual((await batch([input, otherWord])).reviewedCues.map(row => row.revision), [version, "20000000-0000-4000-8000-000000000099"]);
    await assert.rejects(() => batch([input, input]), /unavailable/);
    await assert.rejects(() => batch([input, { ...otherWord, learning: "zh-ja" }]), /unavailable/);
    // The old API accepted these session defaults even without BEGIN. The
    // wrapper must instead check out a connection and own an actual BEGIN.
    await db`SET default_transaction_isolation = 'repeatable read'`;
    await db`SET default_transaction_read_only = on`;
    assert.deepEqual(await read(input), { revision: version, cue: "synthetic reviewed cue" });
    await db`SET default_transaction_read_only = off`;
    await db`SET default_transaction_isolation = 'read committed'`;
    await assert.rejects(() => read({ ...input, subjectId: otherSubject }), /unavailable/);
    await assert.rejects(() => read({ ...input, scopeRevision: version }), /unavailable/);
    await assert.rejects(() => read({ ...input, ui: "ja" }), /unavailable/);
    for (const key of ["candidateSha256", "answerSetSha256", "choicePoolSha256"] as const) {
      await assert.rejects(() => read({ ...input, [key]: hash("f") }), /unavailable/);
    }
    await assert.rejects(() => withReviewedPracticeCueSnapshot(db, otherSubject, async () => ({ input, value: null })), /unavailable/);
    await db`UPDATE words SET category='transportation' WHERE id='sample-word'`;
    await assert.rejects(() => read(input), /unavailable/);
    await db`INSERT INTO user_entitlements VALUES (${subjectId}::uuid,'pro',now()+interval '1 day')`;
    assert.equal((await read(input)).revision, version);
    await db`UPDATE user_entitlements SET expires_at=now()-interval '1 day' WHERE user_id=${subjectId}::uuid`;
    await assert.rejects(() => read(input), /unavailable/);
    await db`UPDATE words SET category='campus' WHERE id='sample-word'`;
    const oldScope = await withReviewedPracticeCueSnapshot(db, subjectId, async tx => {
      await tx`SELECT count(*) FROM user_atlas_scope_settings`;
      await writer`UPDATE user_atlas_scope_settings SET destination='australia', revision=${version}::uuid WHERE user_id=${subjectId}::uuid`;
      return { input, value: "old scope" };
    });
    assert.equal(oldScope.reviewedCue.revision, version);
    await assert.rejects(() => read(input), /unavailable/);
    await writer`UPDATE user_atlas_scope_settings SET destination='japan', revision=${scopeRevision}::uuid WHERE user_id=${subjectId}::uuid`;
    await assert.rejects(() => db`UPDATE atlas_reviewed_practice_cues SET cue='modified' WHERE revision=${version}::uuid`, /immutable/);
    await assert.rejects(() => db`DELETE FROM atlas_reviewed_practice_cues WHERE revision=${version}::uuid`, /immutable/);
    // A different connection revokes after the callback establishes its
    // snapshot. The wrapper reads the old version within that snapshot;
    // a subsequent wrapper transaction must see the revocation.
    const beforeRevocation = await withReviewedPracticeCueSnapshot(db, subjectId, async tx => {
      await tx`SELECT count(*) FROM atlas_reviewed_practice_cues`;
      await writer`UPDATE atlas_reviewed_practice_cues SET revoked_at=now() WHERE revision=${version}::uuid`;
      return { input, value: "snapshot" };
    });
    assert.equal(beforeRevocation.reviewedCue.revision, version);
    await assert.rejects(() => read(input), /unavailable/);
    await assert.rejects(() => db`UPDATE atlas_reviewed_practice_cues SET revoked_at=NULL WHERE revision=${version}::uuid`, /immutable/);
    let n = 2;
    for (const destination of ["japan", "australia"] as const) for (const learning of ["zh-en", "zh-ja"] as const) {
      const variant = { ...input, destination, learning };
      await db`UPDATE user_atlas_scope_settings SET destination=${destination},learning_direction=${learning} WHERE user_id=${subjectId}::uuid`;
      const id = `20000000-0000-4000-8000-${String(n++).padStart(12, "0")}`;
      await insert(variant, id);
      assert.equal((await read(variant)).revision, id);
      await assert.rejects(() => read({ ...variant, destination: destination === "japan" ? "australia" : "japan" }), /unavailable/);
    }
  } finally {
    if (previousPolicy === undefined) delete process.env.MEMBERSHIP_POLICY; else process.env.MEMBERSHIP_POLICY = previousPolicy;
    await db.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
    await writer.end();
  }
});
