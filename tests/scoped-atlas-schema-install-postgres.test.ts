import assert from "node:assert/strict";
import test from "node:test";
import postgres from "postgres";
import { installScopedAtlasSchema, readScopedAtlasSchemaBundle } from "../lib/scoped-atlas-schema-install";

const url = process.env.SCOPED_ATLAS_SCHEMA_TEST_DATABASE_URL;
test("Atlas install preserves existing progress and commits or rolls back all prerequisites", {skip: !url}, async () => {
  const target = new URL(url!);
  assert(["127.0.0.1", "localhost", "[::1]"].includes(target.hostname));
  assert.equal(target.pathname, "/tuji_au_test");
  const admin = postgres(url!, {max:1, onnotice:() => {}});
  const operator = postgres(url!, {max:1, onnotice:() => {}});
  const {statements} = readScopedAtlasSchemaBundle();
  const subject = "00000000-0000-4000-8000-000000000096";
  try {
    await admin.unsafe(`
      CREATE ROLE anon NOLOGIN;
      CREATE ROLE authenticated NOLOGIN;
      CREATE ROLE auth_owner NOLOGIN;
      CREATE ROLE atlas_operator NOLOGIN BYPASSRLS;
      CREATE SCHEMA auth AUTHORIZATION auth_owner;
      CREATE TABLE auth.users(id uuid PRIMARY KEY);
      CREATE TABLE auth.sessions(id uuid PRIMARY KEY, user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE);
      CREATE FUNCTION auth.uid() RETURNS uuid STABLE LANGUAGE sql AS $$
        SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
      ALTER TABLE auth.users OWNER TO auth_owner;
      ALTER TABLE auth.sessions OWNER TO auth_owner;
      ALTER FUNCTION auth.uid() OWNER TO auth_owner;
      ALTER TABLE auth.users ENABLE ROW LEVEL SECURITY;
      ALTER TABLE auth.sessions ENABLE ROW LEVEL SECURITY;
      REVOKE CREATE ON SCHEMA public FROM PUBLIC, anon, authenticated;
      GRANT USAGE, CREATE ON SCHEMA public TO atlas_operator;
      GRANT USAGE ON SCHEMA auth TO atlas_operator, authenticated;
      GRANT SELECT,UPDATE,REFERENCES ON auth.users TO atlas_operator;
      GRANT SELECT,UPDATE ON auth.sessions TO atlas_operator;
      CREATE TABLE words(id text PRIMARY KEY);
      CREATE TABLE cards(id bigint PRIMARY KEY);
      CREATE TABLE user_cards(user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
        card_id bigint REFERENCES cards(id) ON DELETE CASCADE, PRIMARY KEY(user_id,card_id));
      CREATE TABLE user_words(user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
        word_id text REFERENCES words(id) ON DELETE CASCADE, target_language text, PRIMARY KEY(user_id,word_id,target_language));
      ALTER TABLE user_cards ENABLE ROW LEVEL SECURITY;
      ALTER TABLE user_words ENABLE ROW LEVEL SECURITY;
      CREATE POLICY user_cards_own ON user_cards FOR ALL USING(auth.uid()=user_id) WITH CHECK(auth.uid()=user_id);
      CREATE POLICY user_words_own ON user_words FOR ALL USING(auth.uid()=user_id) WITH CHECK(auth.uid()=user_id);
      GRANT SELECT,INSERT,UPDATE,DELETE ON user_cards,user_words TO authenticated;
      CREATE TABLE user_entitlements(user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE);
      CREATE TABLE user_entitlement_grants(user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE);
      CREATE TABLE user_lifetime_entitlements(user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE);
      CREATE TABLE credit_accounts(user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
        environment text, PRIMARY KEY(user_id,environment));
      CREATE TABLE credit_user_policies(user_id uuid,environment text,
        FOREIGN KEY(user_id,environment) REFERENCES credit_accounts(user_id,environment) ON DELETE CASCADE);
      ALTER TABLE words OWNER TO atlas_operator;
      ALTER TABLE user_cards OWNER TO atlas_operator;
      ALTER TABLE user_words OWNER TO atlas_operator;
      ALTER TABLE user_entitlements OWNER TO atlas_operator;
      ALTER TABLE user_entitlement_grants OWNER TO atlas_operator;
      ALTER TABLE user_lifetime_entitlements OWNER TO atlas_operator;
      ALTER TABLE credit_accounts OWNER TO atlas_operator;
      ALTER TABLE credit_user_policies OWNER TO atlas_operator;
    `);
    await operator`SET ROLE atlas_operator`;
    await admin`INSERT INTO auth.users VALUES(${subject}::uuid)`;
    await admin`INSERT INTO words VALUES('maglev-train')`;
    await admin`INSERT INTO cards VALUES(900719)`;
    await admin`INSERT INTO user_cards VALUES(${subject}::uuid,900719)`;
    await admin`INSERT INTO user_words VALUES(${subject}::uuid,'maglev-train','ja')`;
    const inspect = () => installScopedAtlasSchema(operator, statements, "check");
    const initial = await inspect();
    assert.equal(initial.installed, false);
    assert.equal(initial.tables.length, 9);
    assert(initial.tables.every(table => !table.present));
    await admin.begin(async tx => {
      await tx`LOCK TABLE user_cards IN ROW EXCLUSIVE MODE`;
      await assert.rejects(installScopedAtlasSchema(operator, statements, "apply"), {code:"55P03"});
    });
    assert.deepEqual(await inspect(), initial);
    const broken = [...statements];
    broken[4] += "\nSELECT 'forced migration rollback'::uuid;";
    await assert.rejects(installScopedAtlasSchema(operator, broken, "apply"), {code:"22P02"});
    assert.deepEqual(await inspect(), initial);
    const installed = await installScopedAtlasSchema(operator, statements, "apply");
    assert.equal(installed.installed, true);
    assert.equal(installed.applied, true);
    assert(installed.tables.every(table => table.present));
    assert.deepEqual(await inspect(), {...installed, applied:false});
    const again = await installScopedAtlasSchema(operator, statements, "apply");
    assert.deepEqual(again, {...installed, applied:false});
    assert.equal((await admin`SELECT count(*)::int AS n FROM user_cards`)[0].n, 1);
    assert.equal((await admin`SELECT count(*)::int AS n FROM user_words`)[0].n, 1);
    await operator`INSERT INTO atlas_srs_owners(user_id) VALUES(${subject}::uuid)`;
    await admin.begin(async tx => {
      await tx`SET LOCAL ROLE authenticated`;
      await tx`SELECT set_config('request.jwt.claim.sub',${subject},true)`;
      await tx`DELETE FROM user_words WHERE user_id=${subject}::uuid`;
    });
    assert.equal((await operator`SELECT count(*)::int AS n FROM atlas_srs_reset_events`)[0].n, 1);
    assert.equal((await operator`SELECT count(*)::int AS n FROM atlas_srs_word_events`)[0].n, 1);
    await admin`DELETE FROM auth.users WHERE id=${subject}::uuid`;
    assert.equal((await operator`SELECT count(*)::int AS n FROM atlas_srs_owners`)[0].n, 0);
    assert.equal((await operator`SELECT count(*)::int AS n FROM atlas_srs_word_events`)[0].n, 0);
    assert.equal((await operator`SELECT count(*)::int AS n FROM atlas_srs_reset_events`)[0].n, 0);
    await operator`ALTER TABLE atlas_scoped_queue_releases DISABLE TRIGGER atlas_scoped_queue_release_immutable_trigger`;
    await assert.rejects(inspect(), /immutability triggers are unavailable/);
  } finally {
    await operator.end();
    await admin.end();
  }
});
