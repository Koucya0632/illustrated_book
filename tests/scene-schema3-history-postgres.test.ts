import assert from "node:assert/strict";
import test from "node:test";
import postgres from "postgres";
import { inspectSchema3History } from "../lib/scenes/schema3-history";
import { migrateSceneReleaseSchema } from "../lib/scenes/schema";

const databaseUrl = process.env.CREDIT_TEST_DATABASE_URL;
test("read-only schema 3 history distinguishes malformed arrays and metadata", { skip: !databaseUrl }, async () => {
  const sql = postgres(databaseUrl!, { max: 1, onnotice: () => {} });
  try {
    await sql.unsafe("DROP TABLE IF EXISTS scene_releases, scene_index");
    const absent = await inspectSchema3History(sql);
    assert.equal(absent.available, false);
    assert.equal(absent.read_only, "on");
    await migrateSceneReleaseSchema(sql);
    const rows = [
      ["good", "published", { scene: { schemaVersion: 3, questions: [{ wordIds: [] }, { wordIds: ["word"] }] } }],
      ["missing", "superseded", { scene: { schemaVersion: 3, questions: [{}, { wordIds: null }, { wordIds: [1] }] } }],
      ["broken", "retired", { scene: { schemaVersion: 3, questions: null } }],
      ["mismatch", "draft", { scene: { schemaVersion: 4, questions: [{ wordIds: [] }] } }],
      ["string-version", "draft", { scene: { schemaVersion: "3", questions: [{ wordIds: [] }] } }],
    ] as const;
    for (const [id, status, pkg] of rows) {
      await sql`INSERT INTO scene_releases(scene_id,revision,status,schema_version,destination,package,package_file)
        VALUES (${id},1,${status},3,'japan',${sql.json(pkg as never)},'fixture.json')`;
    }
    const result = await inspectSchema3History(sql);
    assert.equal(result.available, true);
    assert.equal(result.read_only, "on");
    assert.deepEqual(result.rows.map(r => [r.scene_id, r.invalid_questions, r.metadata_matches]), [
      ["broken", -1, true], ["good", 0, true], ["mismatch", 0, false], ["missing", 3, true], ["string-version", 0, false],
    ]);
    const [count] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM scene_releases`;
    assert.equal(count.n, 5);
  } finally { await sql.end(); }
});
