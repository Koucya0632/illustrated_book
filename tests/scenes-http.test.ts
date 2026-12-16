import assert from "node:assert/strict";
import { test } from "node:test";
import { CATALOGUE_CLIENT_CACHE } from "../lib/cache-headers";
import { createScenesHandlers } from "../lib/scenes/http";
import type { SceneCatalog, SceneChannel } from "../lib/scenes/releases";

process.env.NEXT_PUBLIC_SUPABASE_URL ??= "https://example.supabase.co";

const catalog: Omit<SceneCatalog, "channel"> = {
  catalogRevision: 7,
  groups: [{ id: "town", title: { "zh-Hant": "在街上", "zh-Hans": "在街上", en: "Around town" }, scenes: ["cafe"] }],
  scenes: [{ id: "cafe", revision: 2, schemaVersion: 3, destination: "japan", package: `${"a".repeat(64)}.json` }],
};

function handlers(options: { user?: string | null; allowed?: string; fails?: boolean; now?: () => number } = {}) {
  const asked: SceneChannel[] = [];
  return {
    asked,
    ...createScenesHandlers({
      async catalog(channel) {
        asked.push(channel);
        if (options.fails) throw new Error("no database");
        return channel === "draft" ? { channel, ...catalog, code: "1a2b3c4d" } : { channel, ...catalog };
      },
      currentUserId: async () => options.user ?? null,
      draftUserIds: () => options.allowed,
      logError: () => {},
      now: options.now,
    }),
  };
}

const get = (path: string, headers: Record<string, string> = {}) => new Request(`https://tuji.test${path}`, { headers });

test("the public catalogue lists what is published and says where the files are", async () => {
  const h = handlers();
  const response = await h.published(get("/api/scenes"));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual({ catalogRevision: body.catalogRevision, groups: body.groups, scenes: body.scenes }, catalog);
  assert.match(body.filesBase, /\/scene-media\/files$/);
  assert.deepEqual(h.asked, ["published"]);
});

test("the CDN keeps the catalogue a minute and never serves it stale, so a rollback is quick", async () => {
  const h = handlers();
  const first = await h.published(get("/api/scenes"));
  const again = await h.published(get("/api/scenes", { "if-none-match": first.headers.get("ETag")! }));
  assert.equal(again.status, 304);
  for (const response of [first, again]) {
    assert.equal(response.headers.get("Cache-Control"), CATALOGUE_CLIENT_CACHE);
    assert.equal(response.headers.get("Vercel-CDN-Cache-Control"), "public, s-maxage=60");
  }
});

test("a minute of requests asks the database once, and a failure is not remembered", async () => {
  let now = 0;
  const options = { now: () => now, fails: true, user: "me", allowed: "me" };
  const h = handlers(options);
  assert.equal((await h.published(get("/api/scenes"))).status, 503);
  options.fails = false;
  assert.equal((await h.published(get("/api/scenes"))).status, 200);
  now = 59_000;
  await h.published(get("/api/scenes"));
  assert.deepEqual(h.asked, ["published", "published"]);
  now = 61_000;
  await h.published(get("/api/scenes"));
  assert.equal(h.asked.length, 3);
  // A draft is looked at right after it is pushed.
  await h.draft(get("/api/scenes/draft"));
  await h.draft(get("/api/scenes/draft"));
  assert.equal(h.asked.length, 5);
});

test("a database failure is a 503 nobody caches", async () => {
  const h = handlers({ fails: true, user: "me", allowed: "me" });
  for (const response of [await h.published(get("/api/scenes")), await h.draft(get("/api/scenes/draft"))]) {
    assert.equal(response.status, 503);
    assert.match(response.headers.get("Cache-Control")!, /no-store/);
    assert.match(response.headers.get("Vercel-CDN-Cache-Control")!, /no-store/);
  }
});

test("drafts are for the listed accounts only", async () => {
  const cases = [
    { user: null, allowed: "me,you", status: 401 },
    { user: "stranger", allowed: "me,you", status: 403 },
    { user: "you", allowed: "me, you", status: 200 },
    // Not set, or set to nothing: nobody gets in.
    { user: "me", allowed: undefined, status: 403 },
    { user: "me", allowed: "", status: 403 },
    { user: "", allowed: "", status: 401 },
  ];
  for (const { status, ...options } of cases) {
    const h = handlers(options);
    const response = await h.draft(get("/api/scenes/draft"));
    assert.equal(response.status, status, JSON.stringify(options));
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    assert.equal(response.headers.get("Vercel-CDN-Cache-Control"), "no-store");
    assert.deepEqual(h.asked, status === 200 ? ["draft"] : []);
  }
});

test("both catalogues say which they are and their number; only the draft one has a code", async () => {
  const h = handlers({ user: "me", allowed: "me" });
  const published = await (await h.published(get("/api/scenes"))).json();
  const draft = await (await h.draft(get("/api/scenes/draft"))).json();
  assert.deepEqual([published.channel, published.catalogRevision, published.code], ["published", 7, undefined]);
  assert.deepEqual([draft.channel, draft.catalogRevision, draft.code], ["draft", 7, "1a2b3c4d"]);
});
