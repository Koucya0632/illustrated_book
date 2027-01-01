// The 物見 publication lifecycle against real PostgreSQL
// (lib/atlas/publication.ts; run by scripts/test-credits-integration.mjs).
//
// THE RED LINES:
//   - An item reports pulled back stays hidden until a human decides: its
//     author can neither re-submit it nor withdraw-and-re-submit it.
//   - Rejecting an item that is already live takes it off 物見.
//   - Reports count toward a takedown only while open; a decision closes them.
//     「不是在這裡拍的」 never counts, and upholding it leaves the card public.
//   - A card withdrawn, rejected, taken down or pulled back by reports leaves no
//     photo in the public bucket, whichever name it was copied under and even
//     when it was decided while the copy was being made.
//   - Deleting a card, its photo or its author's account takes every public
//     photo along, those no public row names included.
//   - Withdrawing and a takedown end sharing to a 景點; a takedown is final.
//   - A re-confirm takes a live card off 物見 until its author submits it
//     again; it never moves a card out of review or out of a takedown.
//   - The gate's verdict is about the words it read: a card renamed before that
//     verdict publishes it waits for a human, on its own or in a 合集, and a
//     human's decision made meanwhile stands. A name 補充 fills in meanwhile
//     is not a rename.
//   - A human approves the words their page showed; anything else is refused.
//   - A 合集's title and 簡介 are public only once the gate or a human has read
//     them as they are: on the way in, and again whenever its author edits them.
//   - The public row follows the owner's 景點 choice, including through a
//     re-confirm and a 合集's publication.
//   - A card over its author's submission limit is not read by the gate and
//     stays exactly as it was.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import postgres from "postgres";
import { ATLAS_SPOT_DDL } from "../lib/atlas/spot-schema";
import { createAtlasPublication, type PublicationPorts, type ScreenDecision } from "../lib/atlas/publication";
import { deleteImageCascade, deleteItemCascade, storagePathsForUser } from "../lib/atlas/deletion";
import { saveConfirmedItem, writeEnrichment } from "../lib/atlas/item-writes";
import { collectionWordsShown, wordsShown } from "../lib/atlas/lifecycle-rules";
import { collectionCoverPath } from "../lib/atlas/collection-cover";
import { limitSubmission } from "../lib/atlas/submission-limit";
import type { AtlasCollectionRow } from "../lib/atlas/types";
import { memoryLimiter } from "./helpers/memory-limiter";

const databaseUrl = process.env.CREDIT_TEST_DATABASE_URL;

const TABLES = [
  "profiles", "user_atlas_images", "user_atlas_recognition_jobs", "user_atlas_candidates", "user_atlas_items",
  "atlas_moderation_events", "user_moderation_state", "atlas_public_items", "atlas_saved_cards", "atlas_reports",
  "atlas_collections", "atlas_collection_items", "atlas_collection_moderation_events",
];

/** The real additive DDL from scripts/migrate.ts for the tables above, in order. */
function lifecycleDdl(): string[] {
  const migration = readFileSync(new URL("../scripts/migrate.ts", import.meta.url), "utf8");
  const start = migration.indexOf("const DDL = [");
  const end = migration.indexOf("\n];", start);
  const body = migration.slice(start, end);
  const statements = [...body.matchAll(/`([\s\S]*?)`/g)].map((m) => m[1]);
  const mentions = (s: string) => TABLES.some((t) => new RegExp(`\\b${t}\\b`).test(s));
  return statements.filter((s) => mentions(s) && !s.includes("${") && !/POLICY|auth\.uid|storage\./.test(s));
}

const approved = (thumbPath: string | null): ScreenDecision => ({
  reviewStatus: "approved", verdict: "approved", categories: [], scores: {}, degraded: false, thumbPath,
});

test("物見 publication lifecycle with real PostgreSQL", { skip: !databaseUrl }, async (t) => {
  const url = new URL(databaseUrl!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  const sql = postgres(databaseUrl!, { max: 10, onnotice: () => {} });
  try {
    await sql`CREATE SCHEMA IF NOT EXISTS auth`;
    await sql`CREATE TABLE IF NOT EXISTS auth.users (id UUID PRIMARY KEY)`;
    await sql`CREATE TABLE IF NOT EXISTS words (id TEXT PRIMARY KEY)`;
    for (const statement of lifecycleDdl()) {
      try {
        await sql.unsafe(statement);
      } catch {
        // Statements about tables this test leaves out (or backfills that need
        // them) are not its business; the checks below say what must exist.
      }
    }
    for (const statement of ATLAS_SPOT_DDL) await sql.unsafe(statement);
    for (const table of TABLES) {
      const [row] = await sql<{ ok: boolean }[]>`SELECT to_regclass(${table}) IS NOT NULL AS ok`;
      assert.ok(row.ok, `missing ${table}`);
    }

    let screen: ScreenDecision = approved("thumbs/x.webp");
    /** What happens to the card while the gate reads it, or while its public image is copied. */
    let meanwhile: { screening?: () => Promise<unknown>; copying?: () => Promise<unknown> } = {};
    const published: string[] = [];
    /** The public bucket: what anyone holding the address can open. */
    const bucket = new Set<string>();
    let removalFails = false;
    /** The cards the gate has read. */
    const read: string[] = [];
    let limit: PublicationPorts["limitSubmission"] = async () => null;
    const ports: PublicationPorts = {
      limitSubmission: (userId) => limit(userId),
      screen: async (item) => {
        read.push(item.id);
        await meanwhile.screening?.();
        return screen;
      },
      publishShareImage: async ({ publicItemId }) => {
        published.push(publicItemId);
        await meanwhile.copying?.();
        bucket.add(`${publicItemId}/thumb.webp`);
        return { path: `${publicItemId}/thumb.webp` };
      },
      removePublicObjects: async (paths) => {
        if (removalFails) throw new Error("storage is down");
        for (const path of paths) bucket.delete(path);
      },
      escalateAt: 3,
    };
    const pub = createAtlasPublication(sql, ports);

    async function user(): Promise<string> {
      const id = randomUUID();
      await sql`INSERT INTO auth.users (id) VALUES (${id})`;
      await sql`INSERT INTO profiles (id, username) VALUES (${id}, ${"TJ" + id.slice(0, 8)}) ON CONFLICT (id) DO NOTHING`;
      return id;
    }
    async function card(owner: string, lang = "ja"): Promise<string> {
      const imageId = randomUUID(), itemId = randomUUID();
      await sql`INSERT INTO user_atlas_images (id, user_id, status, original_path, thumb_path, recognition_path, mime_type, byte_size, sha256)
        VALUES (${imageId}, ${owner}, 'cards_ready', 'o.webp', 'thumbs/x.webp', 'r.webp', 'image/webp', 10, ${imageId})`;
      await sql`INSERT INTO user_atlas_items (id, user_id, image_id, target_language, primary_label, lemma, display_zh_hant, correction_source)
        VALUES (${itemId}, ${owner}, ${imageId}, ${lang}, 'lantern', ${"提灯" + itemId.slice(0, 4)}, '燈籠', 'candidate')`;
      return itemId;
    }
    const item = async (id: string) => (await sql`SELECT * FROM user_atlas_items WHERE id = ${id}`)[0];
    /** What the admin's page shows of the card right now, as it sends it back. */
    const shown = async (id: string) => wordsShown((await item(id)) as Parameters<typeof wordsShown>[0]);
    const publicRow = async (id: string) => (await sql`SELECT * FROM atlas_public_items WHERE source_item_id = ${id}`)[0];
    const slugOf = async (id: string) => (await publicRow(id)).public_slug as string;
    async function live(owner: string): Promise<string> {
      const id = await card(owner);
      const submitted = await pub.submit(owner, id);
      assert.ok(submitted.ok && submitted.published);
      return id;
    }
    /** The card's photos anyone can open right now, by either name they are stored under. */
    const photos = async (id: string) => {
      const slug = (await item(id)).public_slug;
      return [...bucket].filter((path) => [id, slug].includes(path.split("/")[0]));
    };
    /** What 合集 publication does for a member: copy its photo, then prepare the card. */
    async function prepare(id: string): Promise<boolean> {
      const { path } = await ports.publishShareImage({ publicItemId: id, privateThumbPath: "thumbs/x.webp" });
      return pub.prepareForCollection(id, path);
    }
    const report = (slug: string, reporter: string, reason = "spam") =>
      pub.fileReport({ subject: { type: "item", slug }, reporterUserId: reporter, reason, detail: null });

    await t.test("a clean submission goes live; only draft, rejected and withdrawn may be submitted", async () => {
      const owner = await user();
      const id = await live(owner);
      assert.equal((await item(id)).review_status, "approved");
      assert.equal((await publicRow(id)).review_status, "approved");
      const again = await pub.submit(owner, id);
      assert.deepEqual(again, { ok: false, reason: "not_allowed" });
      assert.deepEqual(await pub.submit(await user(), id), { ok: false, reason: "not_found" });
    });

    await t.test("a card over its author's limit is not read and stays as it was", async () => {
      const owner = await user(), other = await user();
      const [draft, rejected, withdrawn] = [await card(owner), await live(owner), await live(owner)];
      assert.ok((await pub.moderate(rejected, "reject")).ok);
      assert.ok((await pub.withdraw(owner, withdrawn)).ok);
      const cards = () => Promise.all([draft, rejected, withdrawn].map(item));
      const events = async () => (await sql`SELECT count(*)::int AS n FROM atlas_moderation_events`)[0].n;
      const before = { cards: await cards(), events: await events() };
      const over = { ok: false, bucket: "b", count: 61, limit: 60, retryAfterSeconds: 40 };
      read.length = 0;
      for (const [available, expected] of [
        [true, { ok: false, reason: "rate_limited", retryAfterSeconds: 40 }],
        [false, { ok: false, reason: "unavailable" }],
      ] as const) {
        limit = async (userId) => userId === owner ? { ...over, available } : null;
        for (const id of [draft, rejected, withdrawn]) {
          assert.deepEqual(await pub.submit(owner, id), expected);
          assert.deepEqual(await pub.submit(owner, id, { deferPublication: true }), expected);
        }
      }
      assert.deepEqual(read, []);
      assert.deepEqual({ cards: await cards(), events: await events() }, before);

      const theirs = await live(other);
      assert.deepEqual(read, [theirs], "nobody else is held up");
      limit = async () => null;
      assert.ok((await pub.submit(owner, draft)).ok, "and it goes through once there is room");
    });

    await t.test("every time a card is sent counts, however often it is taken back; one that cannot be sent does not", async () => {
      const owner = await user(), restricted = await user();
      const [id, theirs] = [await card(owner), await card(restricted)];
      await sql`INSERT INTO user_moderation_state (user_id, state) VALUES (${restricted}, 'restricted')`;
      const hit = memoryLimiter();
      const counted: string[] = [];
      limit = (userId) => {
        counted.push(userId);
        return limitSubmission(userId, hit);
      };
      read.length = 0;
      let sent = 0;
      for (; sent < 100; sent++) {
        const out = await pub.submit(owner, id);
        if (!out.ok) {
          assert.equal(out.reason, "rate_limited");
          break;
        }
        assert.deepEqual(await pub.submit(owner, id), { ok: false, reason: "not_allowed" });
        assert.ok((await pub.withdraw(owner, id)).ok);
      }
      assert.equal(sent, 60);
      assert.equal(read.length, 60);

      counted.length = 0;
      assert.deepEqual(await pub.submit(restricted, theirs), { ok: false, reason: "restricted" });
      assert.deepEqual(await pub.submit(await user(), id), { ok: false, reason: "not_found" });
      assert.deepEqual(counted, []);
      limit = async () => null;
    });

    await t.test("an item reports pulled back cannot be put back up by its author", async () => {
      const owner = await user();
      const id = await live(owner);
      const slug = await slugOf(id);
      for (let i = 0; i < 3; i++) await report(slug, await user());
      assert.equal((await item(id)).review_status, "pending_review");
      assert.equal((await publicRow(id)).review_status, "takedown");

      assert.deepEqual(await pub.submit(owner, id), { ok: false, reason: "not_allowed" });
      assert.deepEqual(await pub.withdraw(owner, id), { ok: false, reason: "not_allowed" });
      assert.equal((await publicRow(id)).review_status, "takedown", "still hidden");

      // A human approves it: back up, and the reports that pulled it are closed.
      const decided = await pub.moderate(id, "approve", await shown(id));
      assert.ok(decided.ok);
      assert.equal((await publicRow(id)).review_status, "approved");
      const [open] = await sql`SELECT count(*)::int AS n FROM atlas_reports WHERE source_item_id = ${id} AND status = 'open'`;
      assert.equal(open.n, 0);
      // So one more report starts from zero instead of re-escalating at once.
      const one = await report(slug, await user());
      assert.ok(one.ok && !one.escalated);
      assert.equal((await publicRow(id)).review_status, "approved");
    });

    await t.test("a high-risk reason escalates on the first report; dismissed reports do not count", async () => {
      const owner = await user();
      const id = await live(owner);
      const slug = await slugOf(id);
      const first = await report(slug, await user());
      const second = await report(slug, await user());
      assert.ok(first.ok && second.ok);
      const reportIds = await sql<{ id: string }[]>`SELECT id::text FROM atlas_reports WHERE source_item_id = ${id}`;
      for (const r of reportIds) assert.ok((await pub.resolveReport(r.id, "dismissed")).ok);
      const third = await report(slug, await user());
      assert.ok(third.ok && !third.escalated, "two dismissed + one open is under the bar");

      const risky = await report(slug, await user(), "inappropriate");
      assert.ok(risky.ok && risky.escalated);
      assert.equal((await publicRow(id)).review_status, "takedown");
      const [event] = await sql`SELECT actor FROM atlas_moderation_events WHERE item_id = ${id} AND phase = 'report'`;
      assert.equal(event.actor, "report:high-risk");
    });

    await t.test("rejecting a live item takes it off 物見", async () => {
      const owner = await user();
      const id = await live(owner);
      assert.ok((await pub.moderate(id, "reject")).ok);
      assert.equal((await item(id)).review_status, "rejected");
      assert.notEqual((await publicRow(id)).review_status, "approved");
      // Rejected is submittable again, and a clean re-submission is public again.
      const back = await pub.submit(owner, id);
      assert.ok(back.ok && back.published);
      assert.equal((await publicRow(id)).review_status, "approved");
    });

    await t.test("withdraw hides, unlinks and ends sharing; a takedown is final", async () => {
      const owner = await user();
      const id = await live(owner);
      const shared = await pub.shareToSpot(owner, id, "asakusa", true);
      assert.ok(shared.ok && shared.spot.spotShared);
      assert.equal((await publicRow(id)).spot_id, "asakusa");

      const withdrawn = await pub.withdraw(owner, id);
      assert.ok(withdrawn.ok);
      assert.deepEqual(await photos(id), []);
      const row = await publicRow(id);
      assert.equal(row.review_status, "withdrawn");
      assert.equal(row.spot_id, null);
      assert.equal((await item(id)).spot_shared, false);
      assert.equal((await item(id)).spot_id, "asakusa", "the private tag stays");

      const back = await pub.submit(owner, id);
      assert.ok(back.ok && back.published);
      assert.equal((await publicRow(id)).spot_id, null, "sharing is opted into again, not restored");

      assert.ok((await pub.moderate(id, "takedown")).ok);
      assert.deepEqual(await pub.submit(owner, id), { ok: false, reason: "not_allowed" });
      assert.deepEqual(await pub.withdraw(owner, id), { ok: false, reason: "not_allowed" });
    });

    await t.test("a card that leaves 物見 takes its public photo with it", async () => {
      const owner = await user();
      const leaves: Record<string, (id: string) => Promise<{ ok: boolean }>> = {
        withdraw: (id) => pub.withdraw(owner, id),
        reject: (id) => pub.moderate(id, "reject"),
        takedown: (id) => pub.moderate(id, "takedown"),
        "a high-risk report": async (id) => report(await slugOf(id), await user(), "inappropriate"),
        "an upheld report": async (id) => {
          await report(await slugOf(id), await user());
          const [filed] = await sql<{ id: string }[]>`SELECT id::text FROM atlas_reports WHERE source_item_id = ${id}`;
          return pub.resolveReport(filed.id, "takedown");
        },
      };
      for (const [how, leave] of Object.entries(leaves)) {
        const id = await live(owner);
        assert.equal((await photos(id)).length, 1, `${how}: public while the card is`);
        assert.ok((await leave(id)).ok, how);
        assert.deepEqual(await photos(id), [], how);
        assert.equal((await publicRow(id)).image_public_path, null, how);
        assert.equal((await item(id)).share_image_path, null, `${how}: nothing left to publish without a new copy`);
      }
    });

    await t.test("a card approved again after leaving 物見 has its photo back", async () => {
      const owner = await user();
      const reported = await live(owner), rejected = await live(owner);
      await report(await slugOf(reported), await user(), "inappropriate");
      assert.ok((await pub.moderate(reported, "approve", await shown(reported))).ok);
      assert.ok((await pub.moderate(rejected, "reject")).ok);
      assert.ok((await pub.submit(owner, rejected)).ok);
      for (const id of [reported, rejected]) {
        assert.deepEqual(await photos(id), [(await publicRow(id)).image_public_path]);
      }
    });

    await t.test("a photo made ready for a 合集 goes when its card is rejected or taken down", async () => {
      const owner = await user();
      for (const action of ["reject", "takedown"] as const) {
        const id = await card(owner);
        assert.ok((await pub.submit(owner, id, { deferPublication: true })).ok);
        assert.equal(await prepare(id), true);
        assert.equal((await photos(id)).length, 1);
        assert.ok((await pub.moderate(id, action)).ok);
        assert.deepEqual(await photos(id), [], action);
        assert.equal((await item(id)).share_image_path, null, action);
      }
      // Renamed in between, so the second copy is made under the other name: both go.
      const alone = (id: string) => pub.submit(owner, id);
      const forCollection = async (id: string) => {
        assert.ok((await pub.submit(owner, id, { deferPublication: true })).ok);
        assert.equal(await prepare(id), true);
      };
      for (const [first, second] of [[alone, forCollection], [forCollection, alone]]) {
        const id = await card(owner);
        await first(id);
        await reconfirm(owner, id, { lemma: "改名" });
        await second(id);
        assert.equal((await photos(id)).length, 2);
        assert.ok((await pub.moderate(id, "takedown")).ok);
        assert.deepEqual(await photos(id), []);
      }
    });

    await t.test("the gate turning a renamed card down takes the photo its old name had", async () => {
      const owner = await user();
      const id = await live(owner);
      await reconfirm(owner, id, { lemma: "改名" });
      assert.equal((await photos(id)).length, 1, "a rename keeps the approved photo");
      screen = { ...approved("thumbs/x.webp"), reviewStatus: "rejected", verdict: "rejected" };
      const out = await pub.submit(owner, id);
      screen = approved("thumbs/x.webp");
      assert.ok(out.ok && out.reviewStatus === "rejected");
      assert.equal((await item(id)).review_status, "rejected");
      assert.deepEqual(await photos(id), []);
    });

    await t.test("a photo copied for a card that is turned down meanwhile does not stay public", async () => {
      const owner = await user();
      for (const when of ["screening", "copying"] as const) {
        for (const action of ["reject", "takedown"] as const) {
          const id = await card(owner);
          meanwhile = { [when]: () => pub.moderate(id, action) };
          const out = await pub.submit(owner, id);
          meanwhile = {};
          assert.ok(out.ok && !out.published);
          assert.deepEqual(await photos(id), [], `${action} while ${when}`);
        }
      }
      const forCollection = await card(owner);
      assert.ok((await pub.submit(owner, forCollection, { deferPublication: true })).ok);
      meanwhile = { copying: () => pub.moderate(forCollection, "reject") };
      assert.equal(await prepare(forCollection), false);
      meanwhile = {};
      assert.deepEqual(await photos(forCollection), [], "for a 合集");

      // Approved by a human while the gate reads it: that copy is the one in use.
      const approvedMeanwhile = await card(owner);
      meanwhile = { screening: async () => pub.moderate(approvedMeanwhile, "approve", await shown(approvedMeanwhile)) };
      await pub.submit(owner, approvedMeanwhile);
      meanwhile = {};
      assert.deepEqual(await photos(approvedMeanwhile), [(await publicRow(approvedMeanwhile)).image_public_path]);
    });

    await t.test("deleting a card, its photo or the account takes every public photo along", async () => {
      const ready = async (owner: string, id: string) => {
        assert.ok((await pub.submit(owner, id, { deferPublication: true })).ok);
        assert.equal(await prepare(id), true);
      };
      const cards: Record<string, { copies: number; make: (owner: string) => Promise<string> }> = {
        live: { copies: 1, make: live },
        "renamed while live": {
          copies: 1,
          make: async (owner) => {
            const id = await live(owner);
            await reconfirm(owner, id, { lemma: "改名" });
            return id;
          },
        },
        "waiting for its 合集": {
          copies: 1,
          make: async (owner) => {
            const id = await card(owner);
            await ready(owner, id);
            return id;
          },
        },
        "copied under both names": {
          copies: 2,
          make: async (owner) => {
            const id = await live(owner);
            await reconfirm(owner, id, { lemma: "改名" });
            await ready(owner, id);
            return id;
          },
        },
        "taken down while storage was failing": {
          copies: 1,
          make: async (owner) => {
            const id = await live(owner);
            const silent = t.mock.method(console, "error", () => {});
            removalFails = true;
            await pub.moderate(id, "takedown");
            removalFails = false;
            silent.mock.restore();
            return id;
          },
        },
      };
      const deletions = {
        card: (owner: string, id: string) => deleteItemCascade(sql, owner, id),
        photo: async (owner: string, id: string) => deleteImageCascade(sql, owner, (await item(id)).image_id),
        account: (owner: string) => storagePathsForUser(sql, owner),
      };
      for (const [state, { copies, make }] of Object.entries(cards)) {
        for (const [what, remove] of Object.entries(deletions)) {
          const owner = await user();
          const id = await make(owner);
          const before = await photos(id);
          assert.equal(before.length, copies, state);
          const left = await remove(owner, id);
          await ports.removePublicObjects(left!.publicPaths);
          assert.deepEqual(before.filter((path) => bucket.has(path)), [], `${what}, ${state}`);
          assert.deepEqual(left!.privatePaths, ["o.webp", "thumbs/x.webp", "r.webp"]);
        }
      }
    });

    await t.test("a card deleted while it is going public leaves no photo", async () => {
      const owner = await user();
      for (const when of ["screening", "copying"] as const) {
        const id = await card(owner);
        const before = new Set(bucket);
        meanwhile = {
          [when]: async () => {
            const left = await deleteItemCascade(sql, owner, id);
            await ports.removePublicObjects(left!.publicPaths);
          },
        };
        const out = await pub.submit(owner, id);
        meanwhile = {};
        assert.ok(out.ok && !out.published, when);
        assert.equal(await item(id), undefined, when);
        assert.deepEqual([...bucket].filter((path) => !before.has(path)), [], when);
      }
    });

    await t.test("a deletion leaves other people's photos, and asks nothing about a card never submitted", async () => {
      const owner = await user(), other = await user();
      const mine = await live(owner), theirs = await live(other);
      const kept = await photos(theirs);
      assert.equal(await deleteItemCascade(sql, owner, theirs), null);
      assert.equal(await deleteImageCascade(sql, owner, (await item(theirs)).image_id), null);
      assert.ok(await item(theirs));
      const draft = await card(owner);
      const { publicPaths } = await storagePathsForUser(sql, owner);
      assert.ok(!publicPaths.some((path) => kept.includes(path)));
      assert.ok(!publicPaths.some((path) => path.startsWith(draft)), "an account can hold thousands of these");
      assert.deepEqual((await deleteItemCascade(sql, owner, draft))!.publicPaths, []);
      assert.ok(await item(mine));
      assert.equal(await item(draft), undefined);
    });

    await t.test("a takedown stands even when its photo cannot be deleted, and says so in the log", async (tt) => {
      const owner = await user();
      const id = await live(owner);
      const logged = tt.mock.method(console, "error", () => {});
      removalFails = true;
      const out = await pub.moderate(id, "takedown");
      removalFails = false;
      assert.ok(out.ok);
      assert.equal((await publicRow(id)).review_status, "takedown");
      assert.equal(logged.mock.callCount(), 1);
      assert.match(JSON.stringify(logged.mock.calls[0].arguments), new RegExp(id));
    });

    await t.test("sharing to a 景點 follows its rules", async () => {
      const owner = await user();
      const privateCard = await card(owner);
      assert.deepEqual(await pub.shareToSpot(owner, privateCard, "asakusa", true), { ok: false, reason: "not_public" });
      const tagged = await pub.shareToSpot(owner, privateCard, "asakusa", false);
      assert.ok(tagged.ok && tagged.spot.spotId === "asakusa");
      const english = await card(owner, "en");
      assert.deepEqual(await pub.shareToSpot(owner, english, "asakusa", false), { ok: false, reason: "spot_not_allowed" });
      assert.deepEqual(await pub.shareToSpot(await user(), privateCard, null, false), { ok: false, reason: "not_found" });
    });

    await t.test("「不是在這裡拍的」 never takes a card down; upholding it removes the card from that spot only", async () => {
      const owner = await user();
      const id = await live(owner);
      const slug = await slugOf(id);
      assert.equal((await report(slug, await user(), "not_here")).ok, false, "not offered before it is shared");
      assert.ok((await pub.shareToSpot(owner, id, "asakusa", true)).ok);
      let last = "";
      for (let i = 0; i < 4; i++) {
        const filed = await report(slug, await user(), "not_here");
        assert.ok(filed.ok && !filed.escalated && filed.target === "item_spot");
      }
      [{ id: last }] = await sql<{ id: string }[]>`SELECT id::text FROM atlas_reports WHERE source_item_id = ${id} ORDER BY id DESC LIMIT 1`;
      assert.equal((await publicRow(id)).review_status, "approved");
      assert.deepEqual(await pub.resolveReport(last, "takedown"), { ok: false, reason: "unsupported" });

      assert.ok((await pub.resolveReport(last, "remove_from_spot")).ok);
      const after = await item(id);
      assert.equal(after.review_status, "approved");
      assert.equal(after.spot_share_revoked, "asakusa");
      assert.equal((await publicRow(id)).spot_id, null);
      assert.equal((await publicRow(id)).review_status, "approved");
      assert.deepEqual(await pub.shareToSpot(owner, id, "asakusa", true), { ok: false, reason: "spot_share_blocked" });
      // Another spot is still open to it.
      assert.ok((await pub.shareToSpot(owner, id, "ueno", true)).ok);
      assert.equal((await publicRow(id)).spot_id, "ueno");
    });

    /** Recognise the card's photo again and confirm it under `lemma` (the capture confirm's write). */
    async function reconfirm(
      owner: string,
      id: string,
      input: {
        lemma?: string;
        displayZhHant?: string;
        displayJa?: string;
        displayEn?: string;
        spotId?: string | null;
        beforeCommit?: () => Promise<void>;
      } = {},
    ) {
      const before = await item(id);
      const jobId = randomUUID(), candidateId = randomUUID();
      await sql`INSERT INTO user_atlas_recognition_jobs (id, user_id, image_id) VALUES (${jobId}, ${owner}, ${before.image_id})`;
      await sql`INSERT INTO user_atlas_candidates (id, user_id, job_id, image_id, level, label, normalized_label, confidence, rank, source)
        VALUES (${candidateId}, ${owner}, ${jobId}, ${before.image_id}, 'primary', 'lantern', 'lantern', 0.9, 0, 'test')`;
      const lemma = input.lemma ?? before.lemma;
      return sql.begin(async (tx) => {
        const saved = await saveConfirmedItem(tx, {
          itemId: id, exists: true, userId: owner, imageId: before.image_id, candidateId,
          targetLanguage: "ja", primaryLabel: "lantern",
          names: {
            lemma, displayZhHant: input.displayZhHant ?? "燈籠",
            displayJa: input.displayJa ?? null, displayEn: input.displayEn ?? null,
            source: lemma === before.lemma ? "candidate" : "manual",
          },
          spotId: input.spotId ?? null, now: new Date(),
        });
        await input.beforeCommit?.();
        return saved;
      });
    }

    await t.test("a re-confirm that moves the spot leaves no public row on the old spot", async () => {
      const owner = await user();
      const id = await live(owner);
      assert.ok((await pub.shareToSpot(owner, id, "asakusa", true)).ok);
      await reconfirm(owner, id, { spotId: "ueno" });
      assert.equal((await item(id)).spot_id, "ueno");
      assert.equal((await item(id)).spot_shared, false);
      assert.equal((await publicRow(id)).spot_id, null, "a moved spot is not shared until opted in again");
    });

    await t.test("a re-confirm takes a live card off 物見 until its author submits it again", async () => {
      const owner = await user();
      const id = await live(owner);
      assert.ok((await pub.shareToSpot(owner, id, "asakusa", true)).ok);

      const saved = await reconfirm(owner, id, { lemma: "改名" });
      assert.equal(saved.lemma, "改名");
      assert.equal(saved.review_status, "withdrawn", "what was approved was the old word");
      assert.equal(saved.visibility, "private");
      assert.equal(saved.spot_shared, false);
      const hidden = await publicRow(id);
      assert.equal(hidden.review_status, "withdrawn");
      assert.equal(hidden.image_public_path, null);
      assert.equal(hidden.spot_id, null);

      // Back through the gate, which sees the new word; 物見 then shows that word.
      const back = await pub.submit(owner, id);
      assert.ok(back.ok && back.published);
      assert.equal((await publicRow(id)).review_status, "approved");
      assert.equal((await publicRow(id)).lemma, "改名");
    });

    await t.test("a re-confirm leaves a card in review, rejected or taken down where it is", async () => {
      const owner = await user();
      const pulled = await live(owner);
      const slug = await slugOf(pulled);
      for (let i = 0; i < 3; i++) await report(slug, await user());
      assert.equal((await item(pulled)).review_status, "pending_review");
      await reconfirm(owner, pulled, { lemma: "改名" });
      assert.equal((await item(pulled)).review_status, "pending_review", "a human still decides it");
      assert.deepEqual(await pub.submit(owner, pulled), { ok: false, reason: "not_allowed" });

      const rejected = await live(owner);
      assert.ok((await pub.moderate(rejected, "reject")).ok);
      await reconfirm(owner, rejected, { lemma: "改名" });
      assert.equal((await item(rejected)).review_status, "rejected");

      const takenDown = await live(owner);
      assert.ok((await pub.moderate(takenDown, "takedown")).ok);
      await reconfirm(owner, takenDown, { lemma: "改名" });
      assert.equal((await item(takenDown)).review_status, "takedown");
      assert.deepEqual(await pub.submit(owner, takenDown), { ok: false, reason: "not_allowed" });
    });

    await t.test("a card renamed while the gate reads it is not published on that verdict", async () => {
      const owner = await user();
      for (const [when, change] of [
        ["screening", { lemma: "改名" }],
        ["screening", { displayZhHant: "改名" }],
        ["screening", { displayJa: "改名" }],
        ["screening", { displayEn: "改名" }],
        ["copying", { lemma: "改名" }],
      ] as const) {
        const id = await card(owner);
        meanwhile = { [when]: () => reconfirm(owner, id, change) };
        const out = await pub.submit(owner, id);
        meanwhile = {};
        const label = `${when} ${JSON.stringify(change)}`;
        assert.ok(out.ok && !out.published && out.reviewStatus === "pending_review", label);
        assert.equal((await item(id)).review_status, "pending_review", label);
        assert.equal(await publicRow(id), undefined, label);
      }
    });

    await t.test("a card confirmed again under the same names while the gate reads it still goes live", async () => {
      const owner = await user();
      const id = await card(owner);
      meanwhile = { screening: () => reconfirm(owner, id) };
      const out = await pub.submit(owner, id);
      meanwhile = {};
      assert.ok(out.ok && out.published);
      assert.equal((await publicRow(id)).review_status, "approved");
    });

    await t.test("the names 補充 fills in while the gate reads a card do not hold it back", async () => {
      const owner = await user();
      const id = await card(owner);
      const { lemma } = await item(id);
      // A card still waiting for its Chinese name carries the lemma in its place.
      await sql`UPDATE user_atlas_items SET display_zh_hant = lemma WHERE id = ${id}`;
      const fill = (displayZhHant: string) => sql.begin((tx) => writeEnrichment(tx, {
        userId: owner, itemId: id, attempt: 1, now: new Date(),
        fields: {
          pronunciation: null, reading: null, readingSegments: null,
          definitionTarget: null, definitionZh: null, definitionJa: null, definitionEn: null,
          displayZhHant, displayJa: "ちょうちん", displayEn: "lantern", enrichment: {},
        },
      }));
      meanwhile = { screening: () => fill("燈籠") };
      const out = await pub.submit(owner, id);
      meanwhile = {};
      assert.ok(out.ok && out.published);
      const row = await publicRow(id);
      assert.deepEqual([row.lemma, row.display_zh_hant], [lemma, "燈籠"]);
    });

    await t.test("an admin's approval is for the words their page showed", async () => {
      const owner = await user();
      const changed = { ok: false, reason: "changed" };
      const waiting = async () => {
        const id = await card(owner);
        screen = { ...approved("thumbs/x.webp"), reviewStatus: "pending_review", verdict: "flagged" };
        assert.ok((await pub.submit(owner, id)).ok);
        screen = approved("thumbs/x.webp");
        return id;
      };
      for (const change of [{ lemma: "改名" }, { displayZhHant: "改名" }, { displayJa: "改名" }, { displayEn: "改名" }]) {
        const label = JSON.stringify(change);
        const id = await waiting();
        const page = await shown(id);
        await reconfirm(owner, id, change);
        const copies = published.length;
        assert.deepEqual(await pub.moderate(id, "approve", page), changed, label);
        assert.equal(published.length, copies, "no public image is made for it");
        assert.equal((await item(id)).review_status, "pending_review", label);
        assert.equal(await publicRow(id), undefined, label);
        // The page read again shows the new words, and those can be approved.
        assert.ok((await pub.moderate(id, "approve", await shown(id))).ok, label);
        assert.equal((await publicRow(id)).review_status, "approved", label);
      }

      // Renamed after the check, while the public image is copied.
      const late = await waiting();
      meanwhile = { copying: () => reconfirm(owner, late, { lemma: "改名" }) };
      assert.deepEqual(await pub.moderate(late, "approve", await shown(late)), changed);
      meanwhile = {};
      assert.equal((await item(late)).review_status, "pending_review");
      assert.equal(await publicRow(late), undefined);

      // A page from before this was sent says nothing about what it showed.
      assert.deepEqual(await pub.moderate(late, "approve"), changed);
      // Taking something down never depends on it.
      assert.ok((await pub.moderate(late, "reject")).ok);
    });

    await t.test("an admin's approval of a 合集 member is for the words their page showed, too", async () => {
      const owner = await user();
      const id = await card(owner);
      screen = { ...approved("thumbs/x.webp"), reviewStatus: "pending_review", verdict: "flagged" };
      assert.ok((await pub.submit(owner, id, { deferPublication: true })).ok);
      screen = approved("thumbs/x.webp");
      const collectionId = randomUUID();
      await sql`INSERT INTO atlas_collections (id, owner_user_id, slug, title, target_language, review_status, content_review_approved_at)
        VALUES (${collectionId}, ${owner}, ${"c-" + collectionId.slice(0, 8)}, '上野', 'ja', 'pending_review', now())`;
      await sql`INSERT INTO atlas_collection_items (collection_id, source_item_id, position) VALUES (${collectionId}, ${id}, 0)`;

      meanwhile = { copying: () => reconfirm(owner, id, { lemma: "改名" }) };
      assert.deepEqual(await pub.moderate(id, "approve", await shown(id)), { ok: false, reason: "changed" });
      meanwhile = {};
      assert.equal((await item(id)).review_status, "pending_review");
      assert.equal(await publicRow(id), undefined);

      assert.deepEqual(await pub.moderate(id, "approve", await shown(id)), { ok: true, deferredToCollections: [collectionId] });
      assert.equal((await publicRow(id)).lemma, "改名");
    });

    const collection = async (id: string) =>
      (await sql<AtlasCollectionRow[]>`SELECT * FROM atlas_collections WHERE id = ${id}`)[0];
    const collectionShown = async (id: string) => collectionWordsShown(await collection(id));
    /** A 合集 of one card its author has not submitted yet; `member` is what the gate says of the card. */
    async function draftCollection(owner: string, member: "approved" | "pending_review" = "approved") {
      const cardId = await card(owner), id = randomUUID();
      await sql`INSERT INTO atlas_collections (id, owner_user_id, slug, title, description, target_language, review_status)
        VALUES (${id}, ${owner}, ${"c-" + id.slice(0, 8)}, '上野', '散步看到的', 'ja', 'draft')`;
      await sql`INSERT INTO atlas_collection_items (collection_id, source_item_id, position) VALUES (${id}, ${cardId}, 0)`;
      if (member === "pending_review") screen = { ...approved("thumbs/x.webp"), reviewStatus: "pending_review", verdict: "flagged" };
      assert.ok((await pub.submit(owner, cardId, { deferPublication: true })).ok);
      screen = approved("thumbs/x.webp");
      if (member === "approved") assert.ok(await pub.prepareForCollection(cardId, `${cardId}/thumb.webp`));
      return { id, cardId };
    }
    async function liveCollection(owner: string) {
      const made = await draftCollection(owner);
      const out = await pub.submitCollection(made.id);
      assert.ok(out.ok && out.published);
      return made;
    }
    const edit = (owner: string, id: string, words: { title?: string; description?: string | null }) =>
      pub.editCollection(id, owner, { title: "上野", description: "散步看到的", coverPublicItemId: null, ...words });
    /** Words the gate hands to a human. */
    const RISKY = [{ title: "看 www.example.com" }, { description: "聯絡 someone@example.com" }];

    await t.test("a live 合集 edited into words the gate stops leaves 物見 until a human approves them", async () => {
      const owner = await user();
      for (const words of RISKY) {
        const label = JSON.stringify(words);
        const { id, cardId } = await liveCollection(owner);
        assert.ok((await edit(owner, id, { title: "上野公園" })).ok);
        assert.deepEqual([(await collection(id)).review_status, (await collection(id)).title], ["approved", "上野公園"], "a clean edit stays live");

        const held = await edit(owner, id, words);
        assert.ok(held.ok && held.collection.review_status === "pending_review", label);
        const row = await collection(id);
        assert.deepEqual([row.title, row.description], [words.title ?? "上野", words.description ?? "散步看到的"], "the edit itself is kept");
        assert.equal((await publicRow(cardId)).review_status, "approved", "its cards stay public in their own right");
        const events = await sql`SELECT phase, verdict FROM atlas_collection_moderation_events WHERE collection_id = ${id} AND verdict = 'flagged'`;
        assert.deepEqual([...events], [{ phase: "auto", verdict: "flagged" }]);
        // Its author cannot put it back, by submitting or by an innocent edit.
        assert.deepEqual(await pub.submitCollection(id), { ok: false, reason: "not_allowed" }, label);
        assert.ok((await edit(owner, id, { title: "谷中" })).ok);
        assert.equal(await pub.publishCollection(id), null, label);
        assert.equal((await collection(id)).review_status, "pending_review", label);

        // Once a human has approved the words, saving them again changes nothing.
        assert.ok((await edit(owner, id, words)).ok);
        assert.ok((await pub.moderateCollection(id, "approve", await collectionShown(id))).ok);
        assert.ok((await edit(owner, id, words)).ok);
        assert.equal((await collection(id)).review_status, "approved", label);
      }
      const { id } = await liveCollection(owner);
      assert.deepEqual(await edit(await user(), id, { title: "別人的" }), { ok: false, reason: "not_found" });
    });

    await t.test("a 合集 waiting for its cards does not go live with words changed meanwhile", async () => {
      const owner = await user();
      for (const words of [...RISKY, { title: "上野公園" }]) {
        const label = JSON.stringify(words);
        const { id, cardId } = await draftCollection(owner, "pending_review");
        const out = await pub.submitCollection(id);
        assert.ok(out.ok && out.reviewStatus === "pending_review" && !out.published);
        assert.ok((await edit(owner, id, words)).ok);
        // The card's approval is what puts a cleared 合集 up.
        const clean = words.title === "上野公園";
        assert.deepEqual(
          await pub.moderate(cardId, "approve", await shown(cardId)),
          { ok: true, deferredToCollections: clean ? [id] : [] }, label);
        assert.equal((await collection(id)).review_status, clean ? "approved" : "pending_review", label);
      }
    });

    await t.test("a withdrawn 合集's earlier approval does not cover its new words", async () => {
      const owner = await user();
      for (const words of RISKY) {
        const label = JSON.stringify(words);
        const { id } = await liveCollection(owner);
        assert.ok((await pub.withdrawCollection(id, owner)).ok);
        assert.ok((await edit(owner, id, words)).ok);
        assert.equal((await collection(id)).review_status, "withdrawn", "editing never submits");
        const out = await pub.submitCollection(id);
        assert.ok(out.ok && out.reviewStatus === "pending_review" && !out.published, label);
        assert.equal(await pub.publishCollection(id), null, label);
        assert.equal((await collection(id)).review_status, "pending_review", label);
      }
    });

    await t.test("the gate clears a 合集's words as they are then, and only one still to be submitted", async () => {
      const owner = await user();
      const { id } = await draftCollection(owner);
      let submitting: ReturnType<typeof pub.submitCollection> | undefined;
      await sql.begin(async (tx) => {
        await tx`UPDATE atlas_collections SET title = '看 www.example.com' WHERE id = ${id}`;
        submitting = pub.submitCollection(id);
        for (let waited = 0; ; waited += 20) {
          const [{ n }] = await sql<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%atlas_collections%'
          `;
          if (n > 0) return;
          assert.ok(waited < 5000, "the submission never waited for the edit");
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      });
      const out = await submitting!;
      assert.ok(out.ok && out.reviewStatus === "pending_review" && !out.published);
      assert.equal((await collection(id)).review_status, "pending_review");

      // Taken down while its cards were being screened: final.
      const gone = await draftCollection(owner);
      assert.ok((await pub.moderateCollection(gone.id, "takedown")).ok);
      assert.deepEqual(await pub.submitCollection(gone.id), { ok: false, reason: "not_allowed" });
      assert.equal((await collection(gone.id)).review_status, "takedown");
      assert.deepEqual(await pub.submitCollection(randomUUID()), { ok: false, reason: "not_found" });
    });

    await t.test("an admin's approval of a 合集 is for the title and 簡介 their page showed", async () => {
      const owner = await user();
      const changed = { ok: false, reason: "changed" };
      for (const words of [{ title: "看 www.example.org" }, { description: "看 www.example.org" }, { title: "上野公園" }]) {
        const label = JSON.stringify(words);
        const { id } = await draftCollection(owner);
        assert.ok((await edit(owner, id, RISKY[0])).ok);
        assert.ok((await pub.submitCollection(id)).ok);
        const page = await collectionShown(id);
        assert.ok((await edit(owner, id, words)).ok);
        assert.deepEqual(await pub.moderateCollection(id, "approve", page), changed, label);
        assert.deepEqual(await pub.moderateCollection(id, "approve"), changed, "a page that does not say what it showed");
        assert.equal((await collection(id)).review_status, "pending_review", label);
        const now = await pub.moderateCollection(id, "approve", await collectionShown(id));
        assert.ok(now.ok && now.collection?.review_status === "approved", label);
        assert.ok((await pub.moderateCollection(id, "reject")).ok, "taking it down never depends on it");
      }
    });

    await t.test("a human's decision made while the gate reads a card stands", async () => {
      const owner = await user();
      for (const action of ["reject", "takedown"] as const) {
        const id = await card(owner);
        meanwhile = { screening: () => pub.moderate(id, action) };
        const out = await pub.submit(owner, id);
        meanwhile = {};
        assert.ok(out.ok && !out.published, action);
        assert.equal((await item(id)).review_status, action === "reject" ? "rejected" : "takedown");
        assert.equal(await publicRow(id), undefined, action);
      }
    });

    await t.test("a 合集 member renamed or rejected on its way in is not approved for it", async () => {
      const owner = await user();
      // While the gate reads it.
      const early = await card(owner);
      meanwhile = { screening: () => reconfirm(owner, early, { lemma: "改名" }) };
      const out = await pub.submit(owner, early, { deferPublication: true });
      meanwhile = {};
      assert.ok(out.ok && out.reviewStatus === "pending_review");
      assert.equal((await item(early)).review_status, "pending_review");

      // After the gate cleared it, while the 合集's images are copied.
      const renamed = await card(owner), rejected = await card(owner);
      for (const id of [renamed, rejected]) {
        const cleared = await pub.submit(owner, id, { deferPublication: true });
        assert.ok(cleared.ok && cleared.reviewStatus === "approved");
      }
      await reconfirm(owner, renamed, { lemma: "改名" });
      assert.ok((await pub.moderate(rejected, "reject")).ok);
      assert.equal(await pub.prepareForCollection(renamed, `${renamed}/thumb.webp`), false);
      assert.equal(await pub.prepareForCollection(rejected, `${rejected}/thumb.webp`), false);
      assert.equal((await item(renamed)).review_status, "withdrawn");
      assert.equal((await item(rejected)).review_status, "rejected");
    });

    await t.test("a 合集 going live waits for a rename in progress, and is held back by it", async () => {
      const owner = await user();
      const id = await card(owner);
      assert.ok((await pub.submit(owner, id, { deferPublication: true })).ok);
      assert.equal(await pub.prepareForCollection(id, `${id}/thumb.webp`), true);
      const collectionId = randomUUID();
      await sql`INSERT INTO atlas_collections (id, owner_user_id, slug, title, target_language, review_status, content_review_approved_at)
        VALUES (${collectionId}, ${owner}, ${"c-" + collectionId.slice(0, 8)}, '上野', 'ja', 'pending_review', now())`;
      await sql`INSERT INTO atlas_collection_items (collection_id, source_item_id, position) VALUES (${collectionId}, ${id}, 0)`;

      let publishing: ReturnType<typeof pub.publishCollection> | undefined;
      await reconfirm(owner, id, {
        lemma: "改名",
        beforeCommit: async () => {
          publishing = pub.publishCollection(collectionId);
          // Commit only once the publication is waiting for this card's row.
          for (let waited = 0; ; waited += 20) {
            const [{ n }] = await sql<{ n: number }[]>`
              SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%atlas_collection_items%'
            `;
            if (n > 0) return;
            assert.ok(waited < 5000, "the publication never waited for the card");
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        },
      });
      assert.equal(await publishing, null);
      assert.equal(await publicRow(id), undefined);
      assert.equal((await item(id)).review_status, "withdrawn");
    });

    await t.test("a 合集's publication writes each member's public row, spot included", async () => {
      const owner = await user();
      const a = await card(owner), b = await card(owner);
      screen = approved("thumbs/x.webp");
      for (const id of [a, b]) {
        const out = await pub.submit(owner, id, { deferPublication: true });
        assert.ok(out.ok && out.reviewStatus === "approved" && !out.published);
        await pub.prepareForCollection(id, `${id}/thumb.webp`);
      }
      await sql`UPDATE user_atlas_items SET spot_id = 'asakusa', spot_shared = true WHERE id = ${a}`;
      const collectionId = randomUUID();
      await sql`INSERT INTO atlas_collections (id, owner_user_id, slug, title, target_language, review_status, content_review_approved_at)
        VALUES (${collectionId}, ${owner}, ${"c-" + collectionId.slice(0, 8)}, '淺草', 'ja', 'pending_review', now())`;
      await sql`INSERT INTO atlas_collection_items (collection_id, source_item_id, position) VALUES (${collectionId}, ${a}, 0), (${collectionId}, ${b}, 1)`;

      const collection = await pub.publishCollection(collectionId);
      assert.equal(collection?.review_status, "approved");
      assert.equal((await publicRow(a)).spot_id, "asakusa");
      assert.equal((await publicRow(b)).spot_id, null);
      const members = await sql`SELECT count(*)::int AS n FROM atlas_collection_items WHERE collection_id = ${collectionId} AND public_item_id IS NOT NULL`;
      assert.equal(members[0].n, 2);

      // Only a live 合集 can be withdrawn by its author; its members stay public.
      const withdrawn = await pub.withdrawCollection(collectionId, owner);
      assert.ok(withdrawn.ok);
      assert.equal((await publicRow(a)).review_status, "approved");
      assert.deepEqual(await pub.withdrawCollection(collectionId, owner), { ok: false, reason: "not_allowed" });
    });

    await t.test("a 合集 reports pulled back cannot be withdrawn by its author", async () => {
      const owner = await user();
      const id = await card(owner);
      await pub.submit(owner, id, { deferPublication: true });
      await pub.prepareForCollection(id, `${id}/thumb.webp`);
      const collectionId = randomUUID(), slug = "c-" + collectionId.slice(0, 8);
      await sql`INSERT INTO atlas_collections (id, owner_user_id, slug, title, target_language, review_status, content_review_approved_at)
        VALUES (${collectionId}, ${owner}, ${slug}, '上野', 'ja', 'pending_review', now())`;
      await sql`INSERT INTO atlas_collection_items (collection_id, source_item_id, position) VALUES (${collectionId}, ${id}, 0)`;
      assert.ok(await pub.publishCollection(collectionId));
      const filed = await pub.fileReport({ subject: { type: "collection", slug }, reporterUserId: await user(), reason: "copyright", detail: null });
      assert.ok(filed.ok && filed.escalated);
      assert.deepEqual(await pub.withdrawCollection(collectionId, owner), { ok: false, reason: "not_allowed" });
    });

    await t.test("a 合集 reports pulled back waits for a decision on it, not on one of its cards", async () => {
      const owner = await user();
      const { id, cardId } = await liveCollection(owner);
      const slug = (await collection(id)).slug;
      const pulled = await pub.fileReport({ subject: { type: "collection", slug }, reporterUserId: await user(), reason: "copyright", detail: null });
      assert.ok(pulled.ok && pulled.escalated);

      // Its card was on 物見 in its own right. Pulled back too, then approved: the
      // card is up again, the 合集 is not.
      const risky = await report(await slugOf(cardId), await user(), "inappropriate");
      assert.ok(risky.ok && risky.escalated);
      assert.ok((await pub.moderate(cardId, "approve", await shown(cardId))).ok);
      assert.equal((await collection(id)).review_status, "pending_review", "the card's approval says nothing about the 合集");
      assert.deepEqual([(await publicRow(cardId)).review_status, (await item(cardId)).visibility], ["approved", "public"]);

      // Nor does its author saving clean words bring it back.
      assert.ok((await edit(owner, id, { title: "上野公園" })).ok);
      assert.equal(await pub.publishCollection(id), null);
      assert.equal((await collection(id)).review_status, "pending_review");

      const decided = await pub.moderateCollection(id, "approve", await collectionShown(id));
      assert.ok(decided.ok && decided.collection?.review_status === "approved");
    });

    await t.test("a card its author submitted only with a 合集 waits for it, whoever holds the 合集", async () => {
      const owner = await user();
      const { id, cardId } = await draftCollection(owner, "pending_review");
      await edit(owner, id, { title: "看 www.example.com" });
      assert.ok((await pub.submitCollection(id)).ok);
      assert.deepEqual(await pub.moderate(cardId, "approve", await shown(cardId)), { ok: true, deferredToCollections: [] });
      assert.equal(await publicRow(cardId), undefined, "not public on its own");
      const decided = await pub.moderateCollection(id, "approve", await collectionShown(id));
      assert.ok(decided.ok && decided.collection?.review_status === "approved");
      assert.equal((await publicRow(cardId)).review_status, "approved");
    });

    await t.test("a 合集 cover never shows a photo that is no longer on 物見", async () => {
      const owner = await user();
      const [a, b, c] = [await card(owner), await card(owner), await card(owner)];
      for (const id of [a, b, c]) {
        const out = await pub.submit(owner, id, { deferPublication: true });
        assert.ok(out.ok && out.reviewStatus === "approved");
        await pub.prepareForCollection(id, `${id}/thumb.webp`);
      }
      const collectionId = randomUUID();
      await sql`INSERT INTO atlas_collections (id, owner_user_id, slug, title, target_language, review_status, content_review_approved_at)
        VALUES (${collectionId}, ${owner}, ${"c-" + collectionId.slice(0, 8)}, '谷中', 'ja', 'pending_review', now())`;
      await sql`INSERT INTO atlas_collection_items (collection_id, source_item_id, position)
        VALUES (${collectionId}, ${a}, 0), (${collectionId}, ${b}, 1), (${collectionId}, ${c}, 2)`;
      assert.ok(await pub.publishCollection(collectionId));
      const cover = async () => (await sql`
        SELECT ${collectionCoverPath(sql)} AS path
        FROM atlas_collections c
        LEFT JOIN atlas_public_items cover ON cover.id = c.cover_public_item_id
        WHERE c.id = ${collectionId}
      `)[0].path;

      await sql`UPDATE atlas_collections SET cover_public_item_id = ${(await publicRow(c)).id} WHERE id = ${collectionId}`;
      assert.equal(await cover(), `${c}/thumb.webp`);
      // Taken down: the chosen cover gives way to the first member still on 物見.
      assert.ok((await pub.moderate(c, "takedown")).ok);
      assert.equal(await cover(), `${a}/thumb.webp`);
      // Pulled back by reports: no longer the fallback either.
      for (let i = 0; i < 3; i++) await report(await slugOf(a), await user());
      assert.equal(await cover(), `${b}/thumb.webp`);
      // Rejected too: nothing of it is left on 物見, so no cover.
      assert.ok((await pub.moderate(b, "reject")).ok);
      assert.equal(await cover(), null);
    });

    await t.test("an author report never escalates, and reporting yourself is a no-op", async () => {
      const author = await user();
      const [{ username }] = await sql`SELECT username FROM profiles WHERE id = ${author}`;
      const filed = await pub.fileReport({ subject: { type: "author", handle: username }, reporterUserId: await user(), reason: "spam", detail: null });
      assert.ok(filed.ok && !filed.already && !filed.escalated);
      const self = await pub.fileReport({ subject: { type: "author", handle: username }, reporterUserId: author, reason: "spam", detail: null });
      assert.ok(self.ok && self.already);
      assert.deepEqual(
        await pub.fileReport({ subject: { type: "author", handle: username }, reporterUserId: await user(), reason: "nope", detail: null }),
        { ok: false, reason: "invalid_reason" },
      );
    });

    await t.test("a restricted author cannot publish or share; a risky photo waits for a human", async () => {
      const owner = await user();
      const id = await card(owner);
      await sql`INSERT INTO user_moderation_state (user_id, state) VALUES (${owner}, 'restricted')`;
      assert.deepEqual(await pub.submit(owner, id), { ok: false, reason: "restricted" });
      await sql`DELETE FROM user_moderation_state WHERE user_id = ${owner}`;

      screen = { ...approved("thumbs/x.webp"), reviewStatus: "pending_review", verdict: "flagged" };
      const flagged = await pub.submit(owner, id);
      assert.ok(flagged.ok && flagged.reviewStatus === "pending_review" && !flagged.published);
      assert.equal(await publicRow(id), undefined);
      screen = approved("thumbs/x.webp");
    });
  } finally {
    await sql.end();
  }
});
