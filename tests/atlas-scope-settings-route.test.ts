import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { createAtlasScopeSettingsHandlers } from "../lib/atlas-scope-settings-handler";
import type { AtlasScopeSettings, AtlasScopeWrite } from "../lib/atlas-scope-settings";

test("actual route binds server identity and DB functions and stays disabled without its flag", async () => {
  const source = readFileSync("app/api/users/atlas-scope/route.ts", "utf8");
  // Execute the actual route body with explicit fake imports. This exercises
  // its wiring, not a Next server, middleware, real authentication or RLS.
  const withoutImports = source.replace(/^import .*;\s*$/gm, "").replace(/^export\s+/gm, "");
  const js = ts.transpileModule(withoutImports, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
  const A = "00000000-0000-4000-8000-000000000001";
  const B = "00000000-0000-4000-8000-000000000002";
  let identity: string | null = A;
  const env: Record<string, string> = {};
  const map = new Map<string, AtlasScopeSettings>();
  const db = {};
  const read = async (_sql: unknown, id: string) => map.get(id) ?? null;
  const write = async (_sql: unknown, id: string, value: AtlasScopeWrite) => {
    if ((map.get(id)?.revision ?? null) !== value.expectedRevision) return null;
    const scope = { destination: value.destination, learningDirection: value.learningDirection, revision: "00000000-0000-4000-8000-000000000001" };
    map.set(id, scope); return scope;
  };
  const route = new Function("scopedAtlasEnabled", "getCurrentUserId", "getSql", "readAtlasScope", "writeAtlasScope", "createAtlasScopeSettingsHandlers", `${js}\nreturn {GET, PUT}`)(
    () => env.ATLAS_SCOPE_SETTINGS_ENABLED === "1", async () => identity, () => db, read, write, createAtlasScopeSettingsHandlers,
  ) as { GET: () => Promise<Response>; PUT: (request: Request) => Promise<Response> };
  const put = (body: unknown) => route.PUT(new Request("https://example.test", { method: "PUT", body: JSON.stringify(body) }));
  const disabled = await route.GET();
  assert.equal(disabled.status, 404);
  assert.equal(disabled.headers.get("Cache-Control"), "no-store");
  env.ATLAS_SCOPE_SETTINGS_ENABLED = "1";
  identity = null;
  assert.equal((await put({ destination: "japan", learningDirection: "zh-en", expectedRevision: null, intendedSubject: A })).status, 401);
  identity = A;
  const saved = await put({ destination: "japan", learningDirection: "zh-en", expectedRevision: null, intendedSubject: A });
  assert.equal(saved.status, 200);
  assert.equal(saved.headers.get("Vercel-CDN-Cache-Control"), "no-store");
  identity = B;
  const b = await (await route.GET()).json();
  assert.equal(b.scope, null); assert.equal(b.subject, B);
  // A's first-write draft must not create B's row if the session switches or retries.
  const replay = await put({ destination: "australia", learningDirection: "zh-ja", expectedRevision: null, intendedSubject: A });
  assert.equal(replay.status, 403);
  assert.equal(replay.headers.get("Cache-Control"), "no-store");
  assert.equal(map.has(B), false);
  assert.equal((await put({ userId: A, destination: "japan", learningDirection: "zh-ja", expectedRevision: null, intendedSubject: B })).status, 400);
  assert.equal(map.get(A)?.learningDirection, "zh-en");
});
