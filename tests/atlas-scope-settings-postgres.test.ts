import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import ts from "typescript";
import { readAtlasScope, writeAtlasScope } from "../lib/atlas-scope-settings-db";
import { createAtlasScopeSettingsHandlers } from "../lib/atlas-scope-settings-handler";
import type { AtlasScopeWrite } from "../lib/atlas-scope-settings";

const url = process.env.ATLAS_SCOPE_TEST_DATABASE_URL;
test("isolated database preserves legacy settings and prevents stale or cross-user scope writes", { skip: !url }, async () => {
  const parsed = new URL(url!);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname));
  assert.equal(parsed.pathname, "/tuji_scope_test");
  const sql = postgres(url!, { max: 4, ssl: false });
  const userA = "00000000-0000-4000-8000-000000000001";
  const userB = "00000000-0000-4000-8000-000000000002";
  const userC = "00000000-0000-4000-8000-000000000003";
  try {
    // The caller must provide a fresh disposable local database; never use a
    // shared or production DB, even if it happens to be reachable locally.
    const existing = await sql<{ count: string }[]>`SELECT count(*)::text AS count FROM pg_class WHERE relname = 'user_atlas_scope_settings'`;
    assert.equal(existing[0].count, "0");
    await sql.unsafe("CREATE ROLE anon; CREATE ROLE authenticated; CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY); CREATE TABLE user_settings (user_id uuid PRIMARY KEY, learning_direction text, destination text)");
    await sql.unsafe(await readFile("scripts/drafts/user-atlas-scope-settings.sql", "utf8"));
    const grants = await sql<{ anon: boolean; authenticated: boolean; rls: boolean }[]>`
      SELECT has_table_privilege('anon', 'user_atlas_scope_settings', 'SELECT') AS anon,
             has_table_privilege('authenticated', 'user_atlas_scope_settings', 'SELECT') AS authenticated,
             (SELECT relrowsecurity FROM pg_class WHERE oid='user_atlas_scope_settings'::regclass) AS rls`;
    assert.deepEqual(grants[0], { anon: false, authenticated: false, rls: true });
    await sql`INSERT INTO auth.users (id) VALUES (${userA}::uuid), (${userB}::uuid), (${userC}::uuid)`;
    await sql`INSERT INTO user_settings VALUES (${userA}::uuid, 'zh-ja', 'japan')`;
    const a = await writeAtlasScope(sql, userA, { destination: "japan", learningDirection: "zh-en", expectedRevision: null });
    assert.ok(a);
    const b = await writeAtlasScope(sql, userB, { destination: "australia", learningDirection: "zh-ja", expectedRevision: null });
    assert.ok(b);
    // Execute the real route's body with fake auth and the real DB repository.
    // This does not emulate Next middleware or real identity verification.
    const routeSource = (await readFile("app/api/users/atlas-scope/route.ts", "utf8"))
      .replace(/^import .*;\s*$/gm, "").replace(/^export\s+/gm, "");
    const js = ts.transpileModule(routeSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
    let currentSubject = userA;
    let routeReads = 0;
    let routeWrites = 0;
    const route = new Function("process", "getCurrentUserId", "getSql", "readAtlasScope", "writeAtlasScope", "createAtlasScopeSettingsHandlers", `${js}\nreturn {GET, PUT}`)(
      { env: { ATLAS_SCOPE_SETTINGS_ENABLED: "1" } }, async () => currentSubject, () => sql,
      async (db: typeof sql, id: string) => { routeReads++; return readAtlasScope(db, id); },
      async (db: typeof sql, id: string, value: AtlasScopeWrite) => { routeWrites++; return writeAtlasScope(db, id, value); },
      createAtlasScopeSettingsHandlers,
    ) as { GET: () => Promise<Response>; PUT: (request: Request) => Promise<Response> };
    const replayBody = { destination: "japan", learningDirection: "zh-en", expectedRevision: null, intendedSubject: userA };
    currentSubject = userC;
    for (const _attempt of ["initial-send", "retry-after-401"]) {
      const response = await route.PUT(new Request("https://example.test/api/users/atlas-scope", { method: "PUT", body: JSON.stringify(replayBody) }));
      assert.equal(response.status, 403);
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      assert.equal(response.headers.get("Vercel-CDN-Cache-Control"), "no-store");
    }
    assert.equal(routeReads, 0); assert.equal(routeWrites, 0);
    assert.equal(await readAtlasScope(sql, userC), null);
    const cResponse = await route.GET();
    assert.equal((await cResponse.json()).subject, userC);
    assert.equal(await writeAtlasScope(sql, userB, { destination: "japan", learningDirection: "zh-ja", expectedRevision: a.revision }), null);
    // A real legacy write leaves the independently stored setting unchanged.
    await sql`UPDATE user_settings SET destination = 'australia', learning_direction = 'zh-en' WHERE user_id = ${userA}::uuid`;
    assert.deepEqual(await readAtlasScope(sql, userA), a);
    const [left, right] = await Promise.all([
      writeAtlasScope(sql, userA, { destination: "australia", learningDirection: "zh-ja", expectedRevision: a.revision }),
      writeAtlasScope(sql, userA, { destination: "japan", learningDirection: "zh-ja", expectedRevision: a.revision }),
    ]);
    assert.equal([left, right].filter(Boolean).length, 1);
    assert.equal(await writeAtlasScope(sql, userA, { destination: "japan", learningDirection: "zh-en", expectedRevision: a.revision }), null);
    assert.deepEqual(await readAtlasScope(sql, userB), b);
    // An old revision cannot create a replacement record after deletion.
    await sql`DELETE FROM user_atlas_scope_settings WHERE user_id = ${userA}::uuid`;
    assert.equal(await writeAtlasScope(sql, userA, { destination: "japan", learningDirection: "zh-en", expectedRevision: a.revision }), null);
    const simultaneousCreate = await Promise.all([
      writeAtlasScope(sql, userA, { destination: "japan", learningDirection: "zh-en", expectedRevision: null }),
      writeAtlasScope(sql, userA, { destination: "australia", learningDirection: "zh-ja", expectedRevision: null }),
    ]);
    assert.equal(simultaneousCreate.filter(Boolean).length, 1);
  } finally { await sql.end(); }
});
