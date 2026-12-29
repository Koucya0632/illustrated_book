// The real queue and stats routes against real PostgreSQL. Run by
// tests/study-queue-postgres.test.ts under Next's server-only condition.
// Stand-ins: what Next provides per request (headers, cache), the connection,
// and the signer for private photos.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test, { mock } from "node:test";
import postgres from "postgres";
import { ATLAS_SPOT_DDL } from "../lib/atlas/spot-schema";
import { choiceKey, choiceReserve } from "../lib/study-choices";
import { stampUserId } from "../lib/supabase/user-id-header";

process.env.SUPABASE_SERVICE_ROLE_KEY = "test-only";
const sql = postgres(process.env.QUEUE_TEST_DATABASE_URL!, { max: 10, onnotice: () => {} });
let signedIn = "";

mock.module("next/headers", { namedExports: {
  headers: async () => { const headers = new Headers(); await stampUserId(headers, signedIn); return headers; },
  cookies: async () => ({ getAll: () => [], get: () => undefined, set: () => {} }),
} });
mock.module("next/cache", { namedExports: {
  unstable_cache: <T,>(read: T) => read, revalidateTag: () => {}, revalidatePath: () => {}, updateTag: () => {},
} });
mock.module(new URL("../lib/db.ts", import.meta.url).href, { namedExports: { getSql: () => sql } });
const signed = (paths: { imagePath: string; thumbPath: string }) => ({ imageUrl: paths.imagePath, thumbUrl: paths.thumbPath });
mock.module(new URL("../lib/atlas/storage.ts", import.meta.url).href, { namedExports: {
  atlasPublicImageUrl: (path: string | null) => path,
  createAtlasImageSignedUrls: async (paths: { imagePath: string; thumbPath: string }) => signed(paths),
  createAtlasImageSignedUrlsBatch: async (all: { imagePath: string; thumbPath: string }[]) => all.map(signed),
} });

/** The real DDL from scripts/migrate.ts. Statements that need Supabase itself fail alone. */
async function createSchema() {
  await sql`CREATE SCHEMA auth`;
  await sql`CREATE TABLE auth.users (id UUID PRIMARY KEY, email TEXT, raw_user_meta_data JSONB DEFAULT '{}', created_at TIMESTAMPTZ DEFAULT now())`;
  const migration = readFileSync(new URL("../scripts/migrate.ts", import.meta.url), "utf8");
  const start = migration.indexOf("const DDL = [");
  const body = migration.slice(start, migration.indexOf("\n];", start));
  const statements = [...body.matchAll(/`([\s\S]*?)`/g)].map(match => match[1]).filter(statement => !statement.includes("${"));
  for (const statement of [...statements, ...ATLAS_SPOT_DDL]) {
    try { await sql.unsafe(statement); } catch { /* checked by the inserts below */ }
  }
}

type Kind = "new" | "due";
const state = (kind: Kind) => kind === "new"
  ? { status: "新卡", reviewed: null } : { status: "學習中", reviewed: new Date(Date.now() - 2 * 86_400_000) };

async function user() {
  const id = randomUUID();
  await sql`INSERT INTO auth.users (id, email) VALUES (${id}, ${id + "@example.test"})`;
  await sql`INSERT INTO profiles (id, username) VALUES (${id}, ${"TJ" + id.slice(0, 8)}) ON CONFLICT DO NOTHING`;
  await sql`INSERT INTO user_settings (user_id, learning_direction) VALUES (${id}, 'zh-en') ON CONFLICT DO NOTHING`;
  return id;
}

let order = 0;
/** A 自製圖鑑 item with its card; `order` keeps the queue in insertion order. */
async function item(userId: string, name: string, kind: Kind, language = "en", zhHant = "名稱") {
  const image = randomUUID(), id = randomUUID(), card = randomUUID(), at = new Date(Date.UTC(2026, 0, 1) + ++order * 1000);
  await sql`INSERT INTO user_atlas_images (id, user_id, status, original_path, thumb_path, recognition_path, mime_type, byte_size, sha256)
    VALUES (${image}, ${userId}, 'cards_ready', 'o.webp', 't.webp', 'r.webp', 'image/webp', 10, ${image})`;
  await sql`INSERT INTO user_atlas_items (id, user_id, image_id, target_language, primary_label, lemma, display_zh_hant, correction_source)
    VALUES (${id}, ${userId}, ${image}, ${language}, ${name}, ${name}, ${zhHant}, 'manual')`;
  await sql`INSERT INTO user_atlas_cards (id, user_id, item_id, image_id, deck_key, card_type, back, created_at)
    VALUES (${card}, ${userId}, ${id}, ${image}, ${"atlas-image-" + language}, 'image_recall', ${name}, ${at})`;
  const { status, reviewed } = state(kind);
  await sql`INSERT INTO user_atlas_card_state (user_id, card_id, status, next_review_at, last_reviewed_at)
    VALUES (${userId}, ${card}, ${status}, ${at}, ${reviewed})`;
  return id;
}

/** A card on 物見 by someone else, saved by `userId`. */
async function saved(userId: string, author: string, name: string, kind: Kind) {
  const source = await item(author, name, "new"), id = randomUUID(), at = new Date(Date.UTC(2026, 0, 1) + ++order * 1000);
  await sql`INSERT INTO atlas_public_items (id, source_item_id, owner_user_id, public_slug, lemma, display_zh_hant, target_language,
      image_public_path, review_status, published_at)
    VALUES (${id}, ${source}, ${author}, ${id}, ${name}, ${"公開" + order}, 'en', 'p.webp', 'approved', now())`;
  await sql`INSERT INTO atlas_saved_cards (user_id, public_item_id, card_type, status, next_review_at, created_at)
    VALUES (${userId}, ${id}, 'image_recall', ${state(kind).status}, ${at}, ${at})`;
}

/** An official word with its English card. Later statuses: 'archived' once it is withdrawn. */
async function word(id: string, name: string) {
  await sql`INSERT INTO categories (id, name, name_zh, emoji) VALUES ('bedroom', 'Bedroom', '臥室', '-') ON CONFLICT DO NOTHING`;
  await sql`INSERT INTO words (id, word, category, part_of_speech, pronunciation, image_url, status)
    VALUES (${id}, ${name}, 'bedroom', 'noun', '', 'w.webp', 'published')`;
  await sql`INSERT INTO word_definitions (word_id, language, definition) VALUES (${id}, 'zh', ${"官方" + name})`;
  const [card] = await sql<{ id: string }[]>`INSERT INTO cards (word_id, card_type, front, back, deck_key)
    VALUES (${id}, '單字卡', ${"官方" + name}, ${name}, 'image-en') RETURNING id`;
  return card.id;
}

/** `userId` learned the card two days ago and it has come due. */
async function learned(userId: string, cardId: string) {
  const at = new Date(Date.now() - 2 * 86_400_000);
  await sql`INSERT INTO user_cards (user_id, card_id, status, next_review_at, last_reviewed_at, created_at)
    VALUES (${userId}, ${cardId}, '學習中', ${new Date(Date.now() - 86_400_000)}, ${at}, ${at})`;
}

interface Stats { total: number; seen: number; due: number; new: number; byStatus: { status: string; c: number }[] }
interface Queue { queue: { word: { word: string }; choices: string[] }[]; stats: Stats }
const pick = ({ total, seen, due, new: fresh }: Stats) => ({ total, seen, due, new: fresh });

test("the study queue and its counts", async t => {
  try {
    await createSchema();
    const { GET: queueRoute } = await import("../app/api/study/queue/route");
    const { GET: statsRoute } = await import("../app/api/study/stats/route");
    async function get<T>(route: (request: Request) => Promise<Response>, query: string): Promise<T> {
      const response = await route(new Request(`https://tuji.test/api/study?learning=zh-en&${query}`));
      const body = await response.json();
      assert.equal(response.status, 200, `${query}: ${JSON.stringify(body)}`);
      return body as T;
    }
    const names = (data: Queue) => data.queue.map(entry => entry.word.word);

    await t.test("the other cards still come, each with four choices", async () => {
      signedIn = await user();
      for (const name of ["-", "Kettle", "—", "Teapot", "- -"]) await item(signedIn, name, "new");
      for (const name of ["–", "Lantern", "Blanket"]) await item(signedIn, name, "due");
      const fresh = await get<Queue>(queueRoute, "mode=new&category=custom");
      assert.deepEqual(names(fresh), ["Kettle", "Teapot"]);
      const due = await get<Queue>(queueRoute, "mode=review");
      assert.deepEqual(names(due), ["Lantern", "Blanket"]);
      for (const entry of [...fresh.queue, ...due.queue]) assert.equal(new Set(entry.choices.map(choiceKey)).size, 4);
    });

    await t.test("such a card takes no place from a full batch", async () => {
      assert.deepEqual(names(await get<Queue>(queueRoute, "mode=new&category=custom&limit=1")), ["Kettle"]);
      assert.deepEqual(names(await get<Queue>(queueRoute, "mode=review&limit=1")), ["Lantern"]);
    });

    await t.test("the counts promise only cards that come", async () => {
      const expected = { total: 4, seen: 2, due: 2, new: 2 };
      assert.deepEqual(pick((await get<Queue>(queueRoute, "mode=new&category=custom")).stats), expected);
      assert.deepEqual(pick((await get<{ stats: Stats }>(statsRoute, "category=custom")).stats), expected);
    });

    await t.test("saved 物見 cards follow the same rule", async () => {
      const author = await user();
      signedIn = await user();
      for (const name of ["- -", "Umbrella"]) await saved(signedIn, author, name, "new");
      for (const name of ["—", "Scarf"]) await saved(signedIn, author, name, "due");
      const fresh = await get<Queue>(queueRoute, "mode=new&category=community&limit=1");
      assert.deepEqual(names(fresh), ["Umbrella"]);
      assert.deepEqual(names(await get<Queue>(queueRoute, "mode=review&limit=1")), ["Scarf"]);
      const expected = { total: 2, seen: 1, due: 1, new: 1 };
      assert.deepEqual(pick(fresh.stats), expected);
      assert.deepEqual(pick((await get<{ stats: Stats }>(statsRoute, "category=community")).stats), expected);
    });

    await t.test("Japanese dashes too, and the long vowel mark is a real name", async () => {
      signedIn = await user();
      for (const name of ["〜", "ー", "提灯"]) await item(signedIn, name, "new", "ja");
      const response = await queueRoute(new Request("https://tuji.test/api/study?learning=zh-ja&mode=new&category=custom"));
      assert.equal(response.status, 200);
      const data = await response.json() as Queue;
      assert.deepEqual(names(data), ["ー", "提灯"]);
      assert.deepEqual(pick(data.stats), { total: 2, seen: 0, due: 0, new: 2 });
    });

    await t.test("a card left without fair options for any other reason is left out alone", async () => {
      signedIn = await user();
      // Shares a meaning with every word that could be offered beside it.
      await item(signedIn, "Everything", "new", "en", choiceReserve.map(word => word.gloss).join("/"));
      await item(signedIn, "Kettle", "new");
      assert.deepEqual(names(await get<Queue>(queueRoute, "mode=new&category=custom")), ["Kettle"]);
    });

    await t.test("an account with only such cards gets an empty queue", async () => {
      signedIn = await user();
      await item(signedIn, "-", "new");
      const data = await get<Queue>(queueRoute, "mode=new&category=custom");
      assert.deepEqual(data.queue, []);
      assert.deepEqual(pick(data.stats), { total: 0, seen: 0, due: 0, new: 0 });
    });

    await t.test("a learned word that was withdrawn leaves the counts with the queue", async () => {
      signedIn = await user();
      await word("test-pillowcase", "Pillowcase");
      await learned(signedIn, await word("test-duvet", "Duvet"));
      await learned(signedIn, await word("test-archived", "Bedwarmer"));
      await learned(signedIn, await word("test-deleted", "Nightcap"));
      await sql`UPDATE words SET status = 'archived' WHERE id = 'test-archived'`;
      await sql`UPDATE words SET deleted_at = now() WHERE id = 'test-deleted'`;

      const review = await get<Queue>(queueRoute, "mode=review");
      assert.deepEqual(names(review), ["Duvet"]);
      const { stats } = await get<{ stats: Stats }>(statsRoute, "category=bedroom");
      assert.deepEqual(pick(stats), { total: 2, seen: 1, due: 1, new: 1 });
      assert.deepEqual(stats.byStatus, [{ status: "學習中", c: 1 }]);
    });

    await t.test("with only withdrawn words due, nothing is offered for review", async () => {
      signedIn = await user();
      const [card] = await sql<{ id: string }[]>`SELECT id FROM cards WHERE word_id = 'test-archived'`;
      await learned(signedIn, card.id);
      assert.deepEqual(names(await get<Queue>(queueRoute, "mode=review")), []);
      assert.equal((await get<{ stats: Stats }>(statsRoute, "")).stats.due, 0);
    });
  } finally {
    await sql.end();
  }
});
