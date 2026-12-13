import test from "node:test";
import assert from "node:assert/strict";
import { parseAtlasScopeWrite, type AtlasScopeSettings } from "../lib/atlas-scope-settings";
import { createAtlasScopeSettingsHandlers } from "../lib/atlas-scope-settings-handler";

test("scope requires explicit null on create and retains all four independent combinations", () => {
  const intendedSubject = "00000000-0000-4000-8000-000000000001";
  for (const destination of ["japan", "australia"]) for (const learningDirection of ["zh-en", "zh-ja"]) {
    assert.deepEqual(parseAtlasScopeWrite({ destination, learningDirection, expectedRevision: null, intendedSubject }), { destination, learningDirection, expectedRevision: null, intendedSubject });
  }
  assert.equal(parseAtlasScopeWrite({ destination: "japan", learningDirection: "zh-en", intendedSubject }), null);
  assert.equal(parseAtlasScopeWrite({ destination: "japan", learningDirection: "zh-en", expectedRevision: null }), null);
  assert.equal(parseAtlasScopeWrite({ destination: "japan", learningDirection: "zh-en", expectedRevision: null, intendedSubject: "bad" }), null);
  assert.equal(parseAtlasScopeWrite({ destination: "japan", learningDirection: "zh-en", expectedRevision: "", intendedSubject }), null);
  assert.equal(parseAtlasScopeWrite({ destination: "japan", learningDirection: "zh-en", expectedRevision: null, intendedSubject, userId: "other" }), null);
  assert.equal(parseAtlasScopeWrite({ destination: "japan", learningDirection: "fr", expectedRevision: null, intendedSubject }), null);
});

test("handler isolates authenticated users and fails closed on disabled, invalid and database error paths", async () => {
  const A = "00000000-0000-4000-8000-000000000001";
  const B = "00000000-0000-4000-8000-000000000002";
  let user: string | null = null;
  let enabled = false;
  let fail = false;
  let writes = 0;
  const storage = new Map<string, AtlasScopeSettings>();
  const handlers = createAtlasScopeSettingsHandlers({
    authenticatedUser: async () => user,
    enabled: () => enabled,
    read: async (id) => { if (fail) throw Error("secret"); return storage.get(id) ?? null; },
    write: async (id, input) => {
      if (fail) throw Error("secret");
      const old = storage.get(id);
      if ((old?.revision ?? null) !== input.expectedRevision) return null;
      const revision = `00000000-0000-4000-8000-${(++writes).toString().padStart(12, "0")}`;
      const value = { destination: input.destination, learningDirection: input.learningDirection, revision };
      storage.set(id, value);
      return value;
    },
  });
  const put = (body: unknown) => handlers.PUT(new Request("https://example.test", { method: "PUT", body: JSON.stringify(body) }));
  const check = (response: Response, status: number) => {
    assert.equal(response.status, status);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(response.headers.get("Vercel-CDN-Cache-Control"), "no-store");
  };
  check(await handlers.GET(), 401);
  user = A; check(await handlers.GET(), 404);
  enabled = true;
  check(await put({ destination: "japan", learningDirection: "zh-en" }), 400);
  assert.equal(writes, 0);
  const created = await put({ destination: "japan", learningDirection: "zh-en", expectedRevision: null, intendedSubject: A });
  check(created, 200);
  const createdBody = await created.json();
  assert.equal(createdBody.subject, A);
  const revision = createdBody.scope.revision;
  check(await put({ destination: "australia", learningDirection: "zh-ja", expectedRevision: null, intendedSubject: A }), 409);
  user = B;
  const second = await (await handlers.GET()).json();
  assert.equal(second.subject, B); assert.equal(second.scope, null);
  // Request captured for A but sent/retried after the token switched to B.
  const before = writes;
  check(await put({ destination: "australia", learningDirection: "zh-ja", expectedRevision: null, intendedSubject: A }), 403);
  check(await put({ destination: "australia", learningDirection: "zh-ja", expectedRevision: revision, intendedSubject: A }), 403);
  assert.equal(writes, before); assert.equal(storage.has(B), false);
  user = A;
  const changed = await put({ destination: "australia", learningDirection: "zh-ja", expectedRevision: revision, intendedSubject: A });
  check(changed, 200);
  check(await put({ destination: "japan", learningDirection: "zh-en", expectedRevision: revision, intendedSubject: A }), 409);
  fail = true;
  const error = await handlers.GET(); check(error, 503);
  assert.equal(JSON.stringify(await error.json()).includes("secret"), false);
});
