import assert from "node:assert/strict";
import test from "node:test";
import postgres from "postgres";
import type { RawScene, ScenePackage } from "../lib/scenes/package";
import {
  SceneReleaseError, bundledImages, catalogFor, importBundled, nextRevision, publishDrafts, releaseRows, rollback, saveDraft,
  type PublishChange, type SceneGroup,
} from "../lib/scenes/releases";
import { migrateSceneReleaseSchema } from "../lib/scenes/schema";

const databaseUrl = process.env.CREDIT_TEST_DATABASE_URL;

const text = (value: string) => ({ "zh-Hant": value, "zh-Hans": value, en: value });

function pkg(id: string, revision: number, title = id, change: Partial<RawScene> = {}): ScenePackage {
  return {
    packageVersion: 1,
    scene: {
      schemaVersion: 3, id, revision, destination: "japan", access: "free",
      title: text(title), summary: text(""), questions: [], ...change,
    },
    media: [{ name: `${id}.mp3`, file: `${"a".repeat(64)}.mp3`, bytes: 3 }],
  };
}

const groups = (...scenes: string[]): SceneGroup[] => [{ id: "town", title: text("在街上"), scenes }];
const hasCode = (code: SceneReleaseError["code"]) => (error: unknown) => error instanceof SceneReleaseError && error.code === code;
const noUpload = async () => {};

test("場面 releases", { skip: !databaseUrl }, async t => {
  const sql = postgres(databaseUrl!, { max: 4, onnotice: () => {} });
  const published = async (id: string) => {
    const [row] = await sql<{ revision: number; package: ScenePackage; package_file: string; restored_from: number | null }[]>`
      SELECT revision, package, package_file, restored_from FROM scene_releases WHERE scene_id = ${id} AND status = 'published'`;
    return row;
  };
  /** Save and publish in one go, for the steps a test is not about. */
  const release = async (p: ScenePackage, list = groups(p.scene.id)) => {
    const { code } = await saveDraft(sql, p, list);
    await publishDrafts(sql, [{ id: p.scene.id, code }]);
  };
  const ids = async (channel: "published" | "draft") => (await catalogFor(sql, channel)).scenes.map(s => s.id);

  t.after(() => sql.end());
  t.beforeEach(async () => {
    await sql.unsafe("DROP TABLE IF EXISTS scene_releases, scene_index");
    await migrateSceneReleaseSchema(sql);
  });

  await t.test("the schema migrates twice, and no public role can read it", async () => {
    await migrateSceneReleaseSchema(sql);
    const rows = await sql<{ relname: string; relrowsecurity: boolean }[]>`
      SELECT relname, relrowsecurity FROM pg_class WHERE relname IN ('scene_releases', 'scene_index') ORDER BY relname`;
    assert.deepEqual(rows.map(r => [r.relname, r.relrowsecurity]), [["scene_index", true], ["scene_releases", true]]);
  });

  await t.test("an empty database has an empty catalogue", async () => {
    assert.deepEqual(await catalogFor(sql, "published"), { groups: [], scenes: [] });
    assert.deepEqual(await catalogFor(sql, "draft"), { groups: [], scenes: [] });
  });

  await t.test("the bundled scenes are imported once, already published", async () => {
    await importBundled(sql, [pkg("cafe", 1), pkg("taxi", 1)], groups("cafe", "taxi"));
    const catalogue = await catalogFor(sql, "published");
    assert.deepEqual(catalogue.groups, groups("cafe", "taxi"));
    assert.deepEqual(catalogue.scenes.map(s => [s.id, s.revision, s.schemaVersion, s.destination, s.draft]),
      [["cafe", 1, 3, "japan", undefined], ["taxi", 1, 3, "japan", undefined]]);
    assert.equal(catalogue.scenes[0].package, (await published("cafe")).package_file);
    await assert.rejects(importBundled(sql, [pkg("hotel", 1), pkg("cafe", 1)], groups("cafe", "hotel")), hasCode("already_imported"));
    assert.deepEqual(await ids("published"), ["cafe", "taxi"]);
  });

  await t.test("a draft takes the next number, and says which when it does not", async () => {
    assert.equal(await nextRevision(sql, "cafe"), 1);
    await importBundled(sql, [pkg("cafe", 1)], groups("cafe"));
    assert.equal(await nextRevision(sql, "cafe"), 2);
    await assert.rejects(saveDraft(sql, pkg("cafe", 3), groups("cafe")),
      (error: unknown) => hasCode("wrong_revision")(error) && /\b2\b/.test((error as Error).message));
    const first = await saveDraft(sql, pkg("cafe", 2), groups("cafe"));
    const second = await saveDraft(sql, pkg("cafe", 2, "改過的標題"), groups("cafe"));
    assert.notEqual(first.code, second.code);
    assert.equal(await nextRevision(sql, "cafe"), 2);
    assert.deepEqual((await releaseRows(sql)).map(r => [r.revision, r.status, r.code]),
      [[1, "published", (await published("cafe")).package_file.slice(0, 8)], [2, "draft", second.code]]);
  });

  await t.test("publishing needs the code of the draft as it is now", async () => {
    const seen = await saveDraft(sql, pkg("taxi", 1), groups("taxi"));
    const changed = await saveDraft(sql, pkg("taxi", 1, "又改了一次"), groups("taxi"));
    await assert.rejects(publishDrafts(sql, [{ id: "taxi", code: seen.code }]), hasCode("wrong_code"));
    assert.deepEqual(await ids("published"), []);
    await publishDrafts(sql, [{ id: "taxi", code: changed.code }]);
    assert.deepEqual(await ids("published"), ["taxi"]);
    assert.equal((await published("taxi")).package.scene.title.en, "又改了一次");
    assert.deepEqual((await catalogFor(sql, "published")).groups, groups("taxi"));
    await assert.rejects(publishDrafts(sql, [{ id: "taxi", code: changed.code }]), hasCode("no_draft"));
  });

  await t.test("publishing says what will change before it does", async () => {
    await importBundled(sql, [pkg("cafe", 1)], groups("cafe"));
    const cafe = await saveDraft(sql, pkg("cafe", 2), groups("taxi", "cafe"));
    const taxi = await saveDraft(sql, pkg("taxi", 1), groups("taxi", "cafe"));
    const said: PublishChange[] = [];
    await publishDrafts(sql, [{ id: "cafe", code: cafe.code }, { id: "taxi", code: taxi.code }], change => {
      said.push(change);
    });
    assert.deepEqual(said, [{
      scenes: [{ id: "cafe", from: 1, to: 2 }, { id: "taxi", from: null, to: 1 }],
      groups: { from: groups("cafe"), to: groups("taxi", "cafe") },
    }]);
  });

  await t.test("a scene the last push does not list cannot go out unseen", async () => {
    const { code } = await saveDraft(sql, pkg("new-a", 1), groups("new-a"));
    await saveDraft(sql, pkg("new-b", 1), groups("new-b"));
    await assert.rejects(publishDrafts(sql, [{ id: "new-a", code }]),
      (error: unknown) => hasCode("unlisted")(error) && /new-a/.test((error as Error).message));
    assert.deepEqual(await ids("published"), []);
  });

  await t.test("publishing one scene cannot take another off the list", async () => {
    await release(pkg("new-a", 1));
    const { code } = await saveDraft(sql, pkg("cafe", 1), groups("cafe"));
    await assert.rejects(publishDrafts(sql, [{ id: "cafe", code }]),
      (error: unknown) => hasCode("unlisted")(error) && /new-a/.test((error as Error).message));
    assert.deepEqual((await catalogFor(sql, "published")).groups, groups("new-a"));
    assert.deepEqual((await releaseRows(sql)).map(r => [r.sceneId, r.status]), [["cafe", "draft"], ["new-a", "published"]]);
  });

  await t.test("one bad entry publishes nothing", async () => {
    const cafe = await saveDraft(sql, pkg("cafe", 1), groups("cafe", "taxi"));
    await saveDraft(sql, pkg("taxi", 1), groups("cafe", "taxi"));
    await assert.rejects(publishDrafts(sql, [{ id: "cafe", code: cafe.code }, { id: "taxi", code: "00000000" }]), hasCode("wrong_code"));
    assert.deepEqual(await ids("published"), []);
    assert.deepEqual((await releaseRows(sql)).map(r => r.status), ["draft", "draft"]);
  });

  await t.test("a scene of an unknown format cannot be published", async () => {
    const { code } = await saveDraft(sql, pkg("future", 1, "future", { schemaVersion: 99 }), groups("future"));
    await assert.rejects(publishDrafts(sql, [{ id: "future", code }]), hasCode("unpublishable_schema"));
    assert.deepEqual(await ids("published"), []);
    assert.deepEqual(await ids("draft"), ["future"]);
  });

  await t.test("the public catalogue's groups list only what is published", async () => {
    const { code } = await saveDraft(sql, pkg("cafe", 1), groups("taxi", "cafe"));
    await saveDraft(sql, pkg("taxi", 1), groups("taxi", "cafe"));
    await publishDrafts(sql, [{ id: "cafe", code }]);
    assert.deepEqual((await catalogFor(sql, "published")).groups, groups("cafe"));
    assert.deepEqual((await catalogFor(sql, "draft")).groups, groups("taxi", "cafe"));
  });

  await t.test("rolling back republishes the version before it under a larger number", async () => {
    await importBundled(sql, [pkg("cafe", 1, "第一版")], groups("cafe"));
    await release(pkg("cafe", 2, "第二版"));
    const uploaded: ScenePackage[] = [];
    assert.deepEqual(await rollback(sql, "cafe", async p => { uploaded.push(p); }), { revision: 3, restoredFrom: 1 });
    const now = await published("cafe");
    assert.equal(now.revision, 3);
    assert.equal(now.restored_from, 1);
    assert.equal(now.package.scene.revision, 3);
    assert.equal(now.package.scene.title.en, "第一版");
    assert.equal(uploaded.length, 1);
    assert.equal(uploaded[0].scene.revision, 3);
    assert.equal((await catalogFor(sql, "published")).scenes[0].package, now.package_file);
  });

  await t.test("rolling back twice never brings the bad version back", async () => {
    await release(pkg("cafe", 1, "第一版"));
    await release(pkg("cafe", 2, "第二版"));
    await release(pkg("cafe", 3, "壞掉的"));
    await rollback(sql, "cafe", noUpload);
    assert.deepEqual([(await published("cafe")).revision, (await published("cafe")).package.scene.title.en], [4, "第二版"]);
    await rollback(sql, "cafe", noUpload);
    assert.deepEqual([(await published("cafe")).revision, (await published("cafe")).package.scene.title.en], [5, "第一版"]);
  });

  await t.test("a bundled scene at its first version has nothing to go back to", async () => {
    await importBundled(sql, [pkg("cafe", 1)], groups("cafe"));
    await assert.rejects(rollback(sql, "cafe", noUpload), hasCode("nothing_to_roll_back"));
    await release(pkg("cafe", 2));
    await rollback(sql, "cafe", noUpload);
    await assert.rejects(rollback(sql, "cafe", noUpload), hasCode("nothing_to_roll_back"));
    assert.deepEqual(await ids("published"), ["cafe"]);
    await assert.rejects(rollback(sql, "nobody", noUpload), hasCode("nothing_to_roll_back"));
  });

  await t.test("a new scene with no earlier version is withdrawn, and can come back", async () => {
    await release(pkg("cafe", 1));
    assert.deepEqual(await rollback(sql, "cafe", noUpload), { withdrawn: true });
    assert.deepEqual(await catalogFor(sql, "published"), { groups: [], scenes: [] });
    assert.equal(await nextRevision(sql, "cafe"), 2);
    await release(pkg("cafe", 2));
    assert.deepEqual(await ids("published"), ["cafe"]);
  });

  await t.test("rolling back drops a draft numbered before it", async () => {
    await release(pkg("cafe", 1));
    await release(pkg("cafe", 2));
    await saveDraft(sql, pkg("cafe", 3), groups("cafe"));
    assert.deepEqual(await rollback(sql, "cafe", noUpload), { revision: 4, restoredFrom: 1 });
    assert.deepEqual((await catalogFor(sql, "draft")).scenes.map(s => [s.revision, s.draft]), [[4, undefined]]);
    assert.equal(await nextRevision(sql, "cafe"), 5);
  });

  await t.test("a failed upload leaves the published version alone", async () => {
    await release(pkg("cafe", 1));
    await release(pkg("cafe", 2, "第二版"));
    await assert.rejects(rollback(sql, "cafe", async () => { throw new Error("no network"); }), /no network/);
    assert.equal((await published("cafe")).package.scene.title.en, "第二版");
    assert.deepEqual((await releaseRows(sql)).map(r => r.status), ["superseded", "published"]);
  });

  await t.test("the draft channel shows drafts over what is published, and one no group lists", async () => {
    await release(pkg("cafe", 1));
    const { code } = await saveDraft(sql, pkg("cafe", 2), groups("cafe"));
    await saveDraft(sql, pkg("unlisted", 1), groups("cafe"));
    const draft = await catalogFor(sql, "draft");
    assert.deepEqual(draft.scenes.map(s => [s.id, s.revision, s.draft]), [["cafe", 2, true], ["unlisted", 1, true]]);
    assert.equal(draft.scenes[0].package.slice(0, 8), code);
    assert.deepEqual(draft.groups, groups("cafe", "unlisted"));
    assert.deepEqual((await catalogFor(sql, "published")).scenes.map(s => [s.id, s.revision]), [["cafe", 1]]);
    // A push that brings no groups keeps the ones there are.
    await saveDraft(sql, pkg("another", 1), null);
    assert.deepEqual((await catalogFor(sql, "draft")).groups, groups("cafe", "another", "unlisted"));
  });

  await t.test("the pictures the apps were built with are those of the bundled scenes only", async () => {
    const image = (name: string, digit: string) => ({ name, file: `${digit.repeat(64)}.jpg`, bytes: 1 });
    const cafe = pkg("cafe", 1);
    cafe.media.push(image("bg-cafe", "b"));
    await importBundled(sql, [cafe], groups("cafe"));
    const revised = pkg("cafe", 2);
    revised.media.push(image("bg-cafe-night", "c"));
    await release(revised);
    assert.deepEqual([...await bundledImages(sql)], [["bg-cafe", `${"b".repeat(64)}.jpg`]]);
  });
});
