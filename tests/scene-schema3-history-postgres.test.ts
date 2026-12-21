import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import { inspectSchema3History, schema3HistoryExitCode } from "../lib/scenes/schema3-history";

const databaseUrl = process.env.CREDIT_TEST_DATABASE_URL;
test("read-only history catches malformed arrays and all schema metadata mismatches", { skip: !databaseUrl }, async () => {
  const target = new URL(databaseUrl!);
  if (process.env.TUJI_DISPOSABLE_TEST_DB !== "1" || target.pathname !== "/tuji_credits_test" ||
      !["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)) {
    throw new Error("test requires the explicit disposable loopback test database");
  }
  const sql = postgres(databaseUrl!, { max: 1, onnotice: () => {} });
  const schema = `scene_history_test_${randomBytes(12).toString("hex")}`;
  let created = false;
  try {
    const absent = await inspectSchema3History(sql, schema);
    assert.equal(absent.available, false);
    assert.equal(absent.read_only, "on");
    assert.equal(schema3HistoryExitCode(absent), 2);
    await sql`CREATE SCHEMA ${sql(schema)}`;
    created = true;
    await sql`CREATE TABLE ${sql(schema)}.scene_releases (
      scene_id text, revision int, status text, schema_version int, package jsonb)`;
    const rows = [
      ["good", "published", 3, { scene: { schemaVersion: 3, questions: [{ wordIds: [] }, { wordIds: ["word"] }] } }],
      ["missing", "superseded", 3, { scene: { schemaVersion: 3, questions: [{}, { wordIds: null }, { wordIds: [1] }] } }],
      ["broken", "retired", 3, { scene: { schemaVersion: 3, questions: null } }],
      ["mismatch", "draft", 3, { scene: { schemaVersion: 4, questions: [{ wordIds: [] }] } }],
      ["string-version", "draft", 3, { scene: { schemaVersion: "3", questions: [{ wordIds: [] }] } }],
      ["reverse-mismatch", "draft", 4, { scene: { schemaVersion: 3, questions: [{ wordIds: [] }] } }],
      ["other-valid", "draft", 4, { scene: { schemaVersion: 4, questions: [{ wordIds: [] }] } }],
    ] as const;
    for (const [id, state, version, pkg] of rows) {
      await sql`INSERT INTO ${sql(schema)}.scene_releases(scene_id,revision,status,schema_version,package)
        VALUES (${id},1,${state},${version},${sql.json(pkg as never)})`;
    }
    const result = await inspectSchema3History(sql, schema);
    assert.equal(result.available, true);
    assert.equal(result.read_only, "on");
    assert.equal(schema3HistoryExitCode(result), 3);
    assert.deepEqual(result.rows.map(r => [r.scene_id, r.schema_version, r.invalid_questions, r.metadata_matches]), [
      ["broken", 3, -1, true], ["good", 3, 0, true], ["mismatch", 3, 0, false], ["missing", 3, 3, true],
      ["reverse-mismatch", 4, 0, false], ["string-version", 3, 0, false],
    ]);
    assert.equal(schema3HistoryExitCode({ available: true, rows: result.rows.filter(r => r.scene_id === "good") }), 0);
    for (const id of ["broken", "missing", "mismatch", "reverse-mismatch", "string-version"]) {
      assert.equal(schema3HistoryExitCode({ available: true, rows: result.rows.filter(r => r.scene_id === id) }), 3);
    }
    const [count] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM ${sql(schema)}.scene_releases`;
    assert.equal(count.n, 7);
  } finally {
    if (created) await sql`DROP SCHEMA ${sql(schema)} CASCADE`;
    await sql.end();
  }
});
