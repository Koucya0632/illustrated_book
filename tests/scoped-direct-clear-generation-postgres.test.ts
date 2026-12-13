import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import postgres from "postgres";

// Disposable local database only. A direct empty DELETE must either be denied
// or invalidate existing scoped answer grants in the same transaction.
const url = process.env.SCOPED_DIRECT_CLEAR_TEST_DATABASE_URL;
test("direct empty clear cannot leave scoped generation unchanged", {skip: !url}, async () => {
  const address = new URL(url!);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(address.hostname));
  assert.equal(address.pathname, "/tuji_au_test");
  const db = postgres(url!, {max: 1, onnotice: () => {}});
  const concurrent = postgres(url!, {max: 1, onnotice: () => {}});
  const subject = "00000000-0000-4000-8000-000000000081";
  const other = "00000000-0000-4000-8000-000000000082";
  try {
    await db`CREATE ROLE authenticated NOLOGIN`;
    await db`CREATE SCHEMA auth`;
    await db`CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$`;
    await db`CREATE TABLE auth.users(id uuid PRIMARY KEY)`;
    await db`INSERT INTO auth.users VALUES (${subject}::uuid),(${other}::uuid)`;
    await db`CREATE TABLE user_cards(user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, card_id bigint NOT NULL, PRIMARY KEY(user_id,card_id))`;
    await db`CREATE TABLE user_words(user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, word_id text NOT NULL, target_language text NOT NULL, PRIMARY KEY(user_id,word_id,target_language))`;
    await db`ALTER TABLE user_cards ENABLE ROW LEVEL SECURITY`;
    await db`ALTER TABLE user_words ENABLE ROW LEVEL SECURITY`;
    await db`CREATE POLICY user_cards_own ON user_cards FOR ALL USING(auth.uid()=user_id) WITH CHECK(auth.uid()=user_id)`;
    await db`CREATE POLICY user_words_own ON user_words FOR ALL USING(auth.uid()=user_id) WITH CHECK(auth.uid()=user_id)`;
    await db`GRANT USAGE ON SCHEMA auth TO authenticated`;
    await db`GRANT SELECT,DELETE ON user_cards,user_words TO authenticated`;
    await db.unsafe(readFileSync(new URL("../docs/drafts/scoped-srs-owner/20261213_scoped_srs_install.sql", import.meta.url), "utf8"));
    if (process.env.SCOPED_DIRECT_CLEAR_CANDIDATE === "1") {
      await db.unsafe(readFileSync(new URL("../docs/drafts/scoped-srs-owner/20261214_authenticated_delete_fence.sql", import.meta.url), "utf8"));
    }
    const [owner] = await db`INSERT INTO atlas_srs_owners(user_id) VALUES (${subject}::uuid) RETURNING owner_id`;
    const [otherOwner] = await db`INSERT INTO atlas_srs_owners(user_id) VALUES (${other}::uuid) RETURNING owner_id`;
    for (const table of ["user_cards", "user_words"]) {
      const [before] = await db`SELECT count(*)::int AS n FROM atlas_srs_reset_events WHERE owner_id=${owner.owner_id}::uuid`;
      let denied = false;
      try {
        await db.begin(async tx => {
          await tx`SET LOCAL ROLE authenticated`;
          await tx`SELECT set_config('request.jwt.claim.sub',${subject},true)`;
          const deleted = table === "user_cards"
            ? await tx`DELETE FROM user_cards WHERE user_id=${subject}::uuid`
            : await tx`DELETE FROM user_words WHERE user_id=${subject}::uuid`;
          assert.equal(deleted.count, 0);
        });
      } catch (error) {
        if ((error as {code?: string}).code !== "42501") throw error;
        denied = true;
      }
      const [after] = await db`SELECT count(*)::int AS n FROM atlas_srs_reset_events WHERE owner_id=${owner.owner_id}::uuid`;
      assert.ok(denied || after.n > before.n, `${table}: successful empty DELETE left the generation unchanged`);
    }
    if (process.env.SCOPED_DIRECT_CLEAR_CANDIDATE === "1") {
      const count = async (id: string) => Number((await db`SELECT count(*)::int AS n FROM atlas_srs_reset_events WHERE owner_id=${id}::uuid`)[0].n);
      const beforeRollback = await count(owner.owner_id);
      await assert.rejects(db.begin(async tx => {
        await tx`SET LOCAL ROLE authenticated`;
        await tx`SELECT set_config('request.jwt.claim.sub',${subject},true)`;
        await tx`DELETE FROM user_cards WHERE user_id=${subject}::uuid`;
        throw new Error("rollback probe");
      }), /rollback probe/);
      assert.equal(await count(owner.owner_id), beforeRollback, "rolled-back delete must not invalidate");

      await assert.rejects(db.begin(async tx => {
        await tx`SET LOCAL ROLE authenticated`;
        await tx`DELETE FROM user_cards WHERE user_id=${subject}::uuid`;
      }), (error: unknown) => (error as {code?: string}).code === "42501");

      await db`INSERT INTO user_cards(user_id,card_id) VALUES (${other}::uuid,1)`;
      const beforeOther = await count(otherOwner.owner_id);
      await db.begin(async tx => {
        await tx`SET LOCAL ROLE authenticated`;
        await tx`SELECT set_config('request.jwt.claim.sub',${subject},true)`;
        const deleted = await tx`DELETE FROM user_cards WHERE user_id=${other}::uuid`;
        assert.equal(deleted.count, 0);
      });
      assert.equal((await db`SELECT count(*)::int AS n FROM user_cards WHERE user_id=${other}::uuid`)[0].n, 1);
      assert.equal(await count(otherOwner.owner_id), beforeOther, "one user cannot invalidate another");

      const beforeNested = await count(owner.owner_id);
      await db.begin(async tx => {
        await tx`SET LOCAL ROLE authenticated`;
        await tx`SELECT set_config('request.jwt.claim.sub',${subject},true)`;
        await tx`CREATE TEMP TABLE nested_delete_probe(n int) ON COMMIT DROP`;
        await tx`CREATE FUNCTION pg_temp.nested_delete_probe() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN DELETE FROM public.user_cards WHERE user_id=auth.uid(); RETURN NEW; END $$`;
        await tx`CREATE TRIGGER nested_delete AFTER INSERT ON nested_delete_probe FOR EACH ROW EXECUTE FUNCTION pg_temp.nested_delete_probe()`;
        await tx`INSERT INTO nested_delete_probe VALUES (1)`;
      });
      assert.ok(await count(owner.owner_id) > beforeNested, "nested authenticated DELETE must also invalidate");

      let locked!: () => void, release!: () => void;
      const acquired = new Promise<void>(resolve => { locked = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      const holder = concurrent.begin(async tx => {
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${subject},642128))`;
        locked();
        await gate;
      });
      await acquired;
      try {
        await assert.rejects(db.begin(async tx => {
          await tx`SET LOCAL ROLE authenticated`;
          await tx`SELECT set_config('request.jwt.claim.sub',${subject},true)`;
          await tx`DELETE FROM user_cards WHERE user_id=${subject}::uuid`;
        }), (error: unknown) => (error as {code?: string}).code === "55P03");
      } finally { release(); await holder; }

      await db`DELETE FROM auth.users WHERE id=${other}::uuid`;
      assert.equal((await db`SELECT 1 FROM atlas_srs_owners WHERE user_id=${other}::uuid`).length, 0);
      assert.equal(await count(otherOwner.owner_id), 0, "account deletion must clean up events");
    }
  } finally {
    await db`DROP OWNED BY authenticated`.catch(() => {});
    await db`DROP ROLE IF EXISTS authenticated`.catch(() => {});
    await db.end();
    await concurrent.end();
  }
});
