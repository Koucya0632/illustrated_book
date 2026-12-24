// The table lockdown against real PostgreSQL, set up the way Supabase does it
// (lib/rls-lockdown.ts; run by scripts/test-credits-integration.mjs).
//
// THE RED LINES:
//   - The client roles hold nothing on any table, view or sequence of ours,
//     including one with an owner policy, and nothing on one created later.
//   - The server's own roles keep what they had.
//   - A relation somebody else owns is left alone instead of failing a deploy.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import { lockDownPublicTables } from "../lib/rls-lockdown";

const databaseUrl = process.env.CREDIT_TEST_DATABASE_URL;
const ROLLBACK = new Error("rollback");

test("the table lockdown with real PostgreSQL", { skip: !databaseUrl }, async (t) => {
  const url = new URL(databaseUrl!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  const admin = postgres(databaseUrl!, { max: 1, onnotice: () => {} });
  const name = `lockdown_${randomUUID().replaceAll("-", "")}`;
  await admin.unsafe(`CREATE DATABASE ${name}`);
  url.pathname = `/${name}`;
  const sql = postgres(url.href, { max: 1, onnotice: () => {} });
  /** Roles belong to the whole server, so nothing here is ever committed. */
  const scratch = async (run: (tx: postgres.TransactionSql) => Promise<void>) => {
    await sql.begin(async (tx) => {
      await run(tx);
      throw ROLLBACK;
    }).catch((error) => {
      if (error !== ROLLBACK) throw error;
    });
  };
  try {
    await t.test("without Supabase's roles it only turns row security on", () => scratch(async (tx) => {
      await tx.unsafe("CREATE TABLE plain (id int)");
      assert.deepEqual(await lockDownPublicTables(tx), ["plain"]);
      assert.deepEqual(await lockDownPublicTables(tx), []);
    }));

    await t.test("with them, the client roles end up holding nothing", () => scratch(async (tx) => {
      // The deploy's role owns the tables and is no superuser, as on Supabase.
      await tx.unsafe(`
        CREATE ROLE lockdown_owner; CREATE ROLE service_role;
        DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
        END $$;
        GRANT USAGE, CREATE ON SCHEMA public TO lockdown_owner;
        GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
        CREATE TABLE theirs (id int); ALTER TABLE theirs ENABLE ROW LEVEL SECURITY; GRANT ALL ON theirs TO anon;
        SET LOCAL ROLE lockdown_owner;
        ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
        ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
        CREATE TABLE owned (id bigserial PRIMARY KEY, owner text, label text);
        ALTER TABLE owned ENABLE ROW LEVEL SECURITY;
        CREATE POLICY owned_own ON owned FOR ALL USING (owner = current_setting('test.uid')) WITH CHECK (owner = current_setting('test.uid'));
        CREATE VIEW owned_view AS SELECT id FROM owned;
        CREATE TABLE "Odd ""name" (id int);
        INSERT INTO owned (owner, label) VALUES ('me', 'a');
      `);
      const writeAsClient = () => tx.savepoint(async (sp) => {
        await sp.unsafe("SET LOCAL ROLE authenticated; SET LOCAL test.uid = 'me'");
        const rows = await sp.unsafe("UPDATE owned SET label = 'b' WHERE owner = 'me' RETURNING id");
        await sp.unsafe("SET LOCAL ROLE lockdown_owner");
        return rows.length;
      });
      const held = async (role: string) => (await tx<{ name: string }[]>`
        SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname <> 'theirs' AND CASE
          WHEN c.relkind = 'S' THEN has_sequence_privilege(${role}, c.oid, 'USAGE,SELECT,UPDATE')
          WHEN c.relkind IN ('r','p','v') THEN has_table_privilege(${role}, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        END ORDER BY 1
      `).map((row) => row.name);
      const everything = ['Odd "name', "owned", "owned_id_seq", "owned_view"];
      assert.deepEqual(await held("authenticated"), everything, "Supabase's defaults");
      assert.equal(await writeAsClient(), 1);

      assert.deepEqual(await lockDownPublicTables(tx), everything);
      assert.deepEqual([await held("anon"), await held("authenticated")], [[], []]);
      assert.deepEqual(await held("service_role"), everything);
      await assert.rejects(writeAsClient(), { code: "42501" });
      assert.equal((await tx`SELECT count(*)::int AS n FROM owned`)[0].n, 1, "the server still reads it");

      await tx.unsafe("CREATE TABLE later (id bigserial)");
      assert.deepEqual([await held("anon"), await held("authenticated")], [[], []], "nor on what is created next");
      assert.deepEqual(await held("service_role"), [...everything, "later", "later_id_seq"].sort());
      assert.deepEqual(await lockDownPublicTables(tx), ["later"], "row security only");
      assert.deepEqual(await lockDownPublicTables(tx), [], "nothing left to do");
    }));
  } finally {
    await sql.end();
    await admin.unsafe(`DROP DATABASE ${name}`);
    await admin.end();
  }
});
