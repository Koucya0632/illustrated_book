import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import { contentFile, encodePackage, type RawScene, type ScenePackage } from "../lib/scenes/package";
import {
  PUBLISHABLE_SCHEMAS, SceneReleaseError, bundledImages, catalogFor, discardDraft, importBundled as realImportBundled, nextRevision, publishCatalog as realPublishCatalog, releaseRows, rollback as realRollback,
  saveDraft as realSaveDraft, type PublishChange, type SceneGroup,
} from "../lib/scenes/releases";
import { migrateSceneReleaseSchema } from "../lib/scenes/schema";
import { readPublicSceneObject } from "../lib/scenes/read-public-object";

const databaseUrl = process.env.CREDIT_TEST_DATABASE_URL;

const text = (value: string) => ({ "zh-Hant": value, "zh-Hans": value, en: value });
const fixtureClip = Buffer.from("old");

function pkg(id: string, revision: number, title = id, change: Partial<RawScene> = {}): ScenePackage {
  return {
    packageVersion: 1,
    scene: {
      schemaVersion: 3, id, revision, destination: "japan", access: "free",
      title: text(title), summary: text(""), questions: [], ...change,
    },
    media: [{ name: `${id}.mp3`, file: contentFile(fixtureClip, "mp3"), bytes: fixtureClip.length }],
  };
}

const groups = (...scenes: string[]): SceneGroup[] => [{ id: "town", title: text("在街上"), scenes }];
const hasCode = (code: SceneReleaseError["code"]) => (error: unknown) => error instanceof SceneReleaseError && error.code === code;
const noUpload = async () => {};
const noRemove = async () => {};

test("場面 releases", { skip: !databaseUrl }, async t => {
  const sql = postgres(databaseUrl!, { max: 4, onnotice: () => {} });
  const objects = new Map<string, Buffer>();
  objects.set(contentFile(fixtureClip, "mp3"), fixtureClip);
  const remember = (pkg: ScenePackage) => { const { file, body } = encodePackage(pkg); objects.set(file, body); };
  const saveDraft: typeof realSaveDraft = async (db, pkg, groups) => { remember(pkg); return realSaveDraft(db, pkg, groups); };
  const importBundled: typeof realImportBundled = async (db, pkgs, groups) => { pkgs.forEach(remember); return realImportBundled(db, pkgs, groups); };
  const publishCatalog: typeof realPublishCatalog = async (db, code, announce) => realPublishCatalog(db, code, announce, async file => {
    const bytes = objects.get(file); if (!bytes) throw new Error(`missing ${file}`); return bytes;
  });
  const rollback: typeof realRollback = (db, id, upload) => realRollback(db, id, async pkg => {
    await upload(pkg); remember(pkg);
  }, async file => {
    const bytes = objects.get(file); if (!bytes) throw new Error(`missing ${file}`); return bytes;
  });
  const published = async (id: string) => {
    const [row] = await sql<{ revision: number; package: ScenePackage; package_file: string; restored_from: number | null }[]>`
      SELECT revision, package, package_file, restored_from FROM scene_releases WHERE scene_id = ${id} AND status = 'published'`;
    return row;
  };
  /** What the Debug app shows above the list. */
  const draftCode = async () => (await catalogFor(sql, "draft")).code!;
  /** Save and publish in one go, for the steps a test is not about. */
  const release = async (p: ScenePackage, list = groups(p.scene.id)) => {
    await saveDraft(sql, p, list);
    await publishCatalog(sql, await draftCode());
  };
  const ids = async (channel: "published" | "draft") => (await catalogFor(sql, channel)).scenes.map(s => s.id);
  const numbers = async () => [(await catalogFor(sql, "published")).catalogRevision, (await catalogFor(sql, "draft")).catalogRevision];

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

  await t.test("an empty database has an empty catalogue, number 0", async () => {
    assert.deepEqual(await catalogFor(sql, "published"), { channel: "published", catalogRevision: 0, groups: [], scenes: [] });
    const { code, ...draft } = await catalogFor(sql, "draft");
    assert.deepEqual(draft, { channel: "draft", catalogRevision: 0, groups: [], scenes: [] });
    assert.match(code!, /^[0-9a-f]{8}$/);
  });

  await t.test("schema 4 with mobile-required fields missing cannot publish when schema 4 is enabled", async () => {
    // This changes the allowlist only in the isolated test process; production stays at [3].
    PUBLISHABLE_SCHEMAS.push(4);
    try {
      const question = { id: "q", kind: "listening", goal: text("Context"),
        phrasings: [{ id: "q.p1", speaker: "teacher", text: "Synthetic", voice: "test",
          audio: "line.mp3", speed: "normal", ambience: false }],
        choices: [{ id: "a", text: text("A"), correct: true }, { id: "b", text: text("B"), correct: false }],
        response: { text: "OK" }, explanation: text("Explanation") };
      const candidate = pkg("jp-new", 1, "New", { schemaVersion: 4, questions: [question] });
      candidate.media = [{ name: "line.mp3", file: contentFile(fixtureClip, "mp3"), bytes: fixtureClip.length }];
      await saveDraft(sql, candidate, groups("jp-new"));
      const before = await numbers();
      await assert.rejects(publishCatalog(sql, await draftCode()), /wordIds/i);
      assert.deepEqual(await numbers(), before);
      assert.deepEqual(await ids("published"), []);
      Object.assign(question, { wordIds: [] });
      await saveDraft(sql, candidate, null);
      await assert.rejects(publishCatalog(sql, await draftCode()), /role/i);
      Object.assign(question.phrasings[0], { role: "first" });
      await saveDraft(sql, candidate, null);
      await assert.rejects(publishCatalog(sql, await draftCode()), /audience/i);
      assert.deepEqual(await ids("published"), []);
      Object.assign(candidate.scene, { audience: { primary: "student", also: [] } });
      Reflect.deleteProperty(question.phrasings[0], "id");
      await saveDraft(sql, candidate, null);
      await assert.rejects(publishCatalog(sql, await draftCode()), /phrasing IDs/i);
      assert.deepEqual(await ids("published"), []);
      Object.assign(question.phrasings[0], { id: "q.p1" });
      const explanation = question.explanation;
      Reflect.deleteProperty(question, "explanation");
      await saveDraft(sql, candidate, null);
      await assert.rejects(publishCatalog(sql, await draftCode()), /mobile question/i);
      assert.deepEqual(await ids("published"), []);
      question.explanation = explanation;
      Object.assign(question.response, { audio: "line.mp3" });
      await saveDraft(sql, candidate, null);
      await assert.rejects(publishCatalog(sql, await draftCode()), /mobile response/i);
      assert.deepEqual(await ids("published"), []);
      Reflect.deleteProperty(question.response, "audio");
      await saveDraft(sql, candidate, null);
      await publishCatalog(sql, await draftCode());
      assert.deepEqual(await ids("published"), ["jp-new"]);
    } finally {
      PUBLISHABLE_SCHEMAS.splice(PUBLISHABLE_SCHEMAS.indexOf(4), 1);
    }
  });

  await t.test("schema 4 mobile contract is also checked on import and before rollback upload", async () => {
    PUBLISHABLE_SCHEMAS.push(4);
    try {
      const broken = pkg("cafe", 1, "Broken", { schemaVersion: 4, questions: [{
        id: "q", kind: "listening", goal: text("Context"), phrasings: [{ speaker: "teacher" }],
        response: { text: "OK" },
      }] });
      await assert.rejects(importBundled(sql, [broken], groups("cafe")), /wordIds/i);
      assert.deepEqual(await ids("published"), []);
      await importBundled(sql, [pkg("cafe", 1)], groups("cafe"));
      await saveDraft(sql, pkg("cafe", 2), groups("cafe"));
      await publishCatalog(sql, await draftCode());
      await sql`UPDATE scene_releases SET schema_version = 4, package = ${sql.json(broken as never)}
        WHERE scene_id = 'cafe' AND revision = 1`;
      const before = await numbers();
      let uploaded = false;
      await assert.rejects(rollback(sql, "cafe", async () => { uploaded = true; }), /wordIds/i);
      assert.equal(uploaded, false);
      assert.equal((await published("cafe")).revision, 2);
      assert.deepEqual(await numbers(), before);
    } finally {
      PUBLISHABLE_SCHEMAS.splice(PUBLISHABLE_SCHEMAS.indexOf(4), 1);
    }
  });

  await t.test("Australian schema 3 may be drafted but cannot publish with a Japanese scene", async () => {
    await saveDraft(sql, pkg("jp-scene", 1), groups("jp-scene", "au-scene"));
    await saveDraft(sql, pkg("au-scene", 1, "Australia", { destination: "australia" }), null);
    const before = await numbers();
    await assert.rejects(publishCatalog(sql, await draftCode()), hasCode("unpublishable_destination"));
    assert.deepEqual(await numbers(), before);
    assert.deepEqual(await ids("published"), []);
    assert.deepEqual(new Set(await ids("draft")), new Set(["jp-scene", "au-scene"]));
  });

  await t.test("Australian bundled imports do not publish any scene", async () => {
    await assert.rejects(importBundled(sql, [pkg("jp-scene", 1),
      pkg("au-scene", 1, "Australia", { destination: "australia" })], groups("jp-scene", "au-scene")), hasCode("unpublishable_destination"));
    assert.deepEqual(await ids("published"), []);
    assert.deepEqual(await numbers(), [0, 0]);
  });

  await t.test("unknown destinations cannot be imported", async () => {
    await assert.rejects(importBundled(sql, [pkg("future", 1, "Future", { destination: "future" })], groups("future")),
      hasCode("unpublishable_destination"));
    assert.deepEqual(await ids("published"), []);
  });

  await t.test("rollback refuses a historical Australian version before upload", async () => {
    await importBundled(sql, [pkg("cafe", 1)], groups("cafe"));
    await saveDraft(sql, pkg("cafe", 2), groups("cafe"));
    await publishCatalog(sql, await draftCode());
    const historic = pkg("cafe", 1, "Old Australia", { destination: "australia" });
    await sql`UPDATE scene_releases SET destination = 'australia', package = ${sql.json(historic as never)}
      WHERE scene_id = 'cafe' AND revision = 1`;
    const before = await numbers();
    let uploaded = false;
    await assert.rejects(rollback(sql, "cafe", async () => { uploaded = true; }), hasCode("unpublishable_destination"));
    assert.equal(uploaded, false);
    assert.equal((await published("cafe")).revision, 2);
    assert.deepEqual(await numbers(), before);
  });

  await t.test("an already-published Australian scene can still be withdrawn", async () => {
    await release(pkg("cafe", 1));
    const historic = pkg("cafe", 1, "Australia", { destination: "australia" });
    await sql`UPDATE scene_releases SET destination = 'australia', package = ${sql.json(historic as never)}
      WHERE scene_id = 'cafe' AND revision = 1`;
    let uploaded = false;
    assert.deepEqual(await rollback(sql, "cafe", async () => { uploaded = true; }), { withdrawn: true });
    assert.equal(uploaded, false);
    assert.deepEqual(await ids("published"), []);
  });

  await t.test("every change moves the number of the catalogues it changes", async () => {
    await importBundled(sql, [pkg("cafe", 1)], groups("cafe"));
    assert.deepEqual(await numbers(), [1, 1]);
    await saveDraft(sql, pkg("cafe", 2), groups("cafe"));
    assert.deepEqual(await numbers(), [1, 2]);
    await saveDraft(sql, pkg("taxi", 1), null);
    assert.deepEqual(await numbers(), [1, 3]);
    await assert.rejects(publishCatalog(sql, "00000000"), hasCode("wrong_code"));
    assert.deepEqual(await numbers(), [1, 3]);
    await publishCatalog(sql, await draftCode());
    assert.deepEqual(await numbers(), [2, 4]);
    await rollback(sql, "cafe", noUpload);
    assert.deepEqual(await numbers(), [3, 5]);
    await saveDraft(sql, pkg("cafe", 4), groups("cafe", "taxi"));
    assert.deepEqual(await numbers(), [3, 6]);
    await discardDraft(sql, "cafe", noRemove);
    assert.deepEqual(await numbers(), [3, 7]);
  });

  await t.test("the draft catalogue has a code over every version, group and order", async () => {
    await importBundled(sql, [pkg("cafe", 1), pkg("taxi", 1)], groups("cafe", "taxi"));
    const first = await draftCode();
    assert.equal(await draftCode(), first);
    assert.equal((await catalogFor(sql, "published")).code, undefined);
    await saveDraft(sql, pkg("cafe", 2), groups("cafe", "taxi"));
    const revised = await draftCode();
    await saveDraft(sql, pkg("cafe", 2), groups("taxi", "cafe"));
    const reordered = await draftCode();
    await saveDraft(sql, pkg("cafe", 2), [{ ...groups("taxi", "cafe")[0], title: text("在路上") }]);
    const renamed = await draftCode();
    assert.equal(new Set([first, revised, reordered, renamed]).size, 4);
    // Saved again as it was: a new number, the same code.
    const number = (await catalogFor(sql, "draft")).catalogRevision;
    await saveDraft(sql, pkg("cafe", 2), [{ ...groups("taxi", "cafe")[0], title: text("在路上") }]);
    assert.equal(await draftCode(), renamed);
    assert.equal((await catalogFor(sql, "draft")).catalogRevision, number + 1);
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

  await t.test("publishing makes the published catalogue the draft one, whole", async () => {
    await importBundled(sql, [pkg("cafe", 1), pkg("bank", 1)], groups("cafe", "bank"));
    const list: SceneGroup[] = [{ id: "shop", title: text("買東西"), scenes: ["taxi", "cafe"] }, ...groups("bank")];
    await saveDraft(sql, pkg("cafe", 2, "第二版"), list);
    await saveDraft(sql, pkg("taxi", 1), list);
    const seen = await catalogFor(sql, "draft");
    await publishCatalog(sql, seen.code!);
    const now = await catalogFor(sql, "published");
    assert.deepEqual(now.groups, seen.groups);
    assert.deepEqual(now.scenes, seen.scenes.map(({ draft: _, ...scene }) => scene));
    assert.equal((await published("cafe")).package.scene.title.en, "第二版");
    assert.deepEqual((await catalogFor(sql, "draft")).scenes.filter(s => s.draft), []);
    await assert.rejects(publishCatalog(sql, await draftCode()), hasCode("nothing_to_publish"));
  });

  await t.test("a draft catalogue changed since its code was read is not published", async () => {
    await release(pkg("cafe", 1));
    await release(pkg("cafe", 2));
    await saveDraft(sql, pkg("taxi", 1), groups("cafe", "taxi"));
    const seen = await draftCode();
    await saveDraft(sql, pkg("taxi", 1, "又改了一次"), groups("cafe", "taxi"));
    await assert.rejects(publishCatalog(sql, seen), hasCode("wrong_code"));
    const again = await draftCode();
    await rollback(sql, "cafe", noUpload);
    await assert.rejects(publishCatalog(sql, again), hasCode("wrong_code"));
    assert.deepEqual(await ids("published"), ["cafe"]);
    assert.deepEqual((await catalogFor(sql, "published")).groups, groups("cafe"));
    await publishCatalog(sql, await draftCode());
    assert.equal((await published("taxi")).package.scene.title.en, "又改了一次");
  });

  await t.test("groups changed on their own go out too", async () => {
    await importBundled(sql, [pkg("cafe", 1), pkg("taxi", 1)], groups("cafe", "taxi"));
    await saveDraft(sql, pkg("cafe", 2), groups("taxi", "cafe"));
    await discardDraft(sql, "cafe", noRemove);
    await publishCatalog(sql, await draftCode());
    assert.deepEqual((await catalogFor(sql, "published")).groups, groups("taxi", "cafe"));
    assert.deepEqual((await catalogFor(sql, "published")).scenes.map(s => [s.id, s.revision]), [["cafe", 1], ["taxi", 1]]);
  });

  await t.test("publishing says what will change before it does", async () => {
    await importBundled(sql, [pkg("cafe", 1)], groups("cafe"));
    await saveDraft(sql, pkg("cafe", 2), groups("taxi", "cafe"));
    await saveDraft(sql, pkg("taxi", 1), groups("taxi", "cafe"));
    const said: PublishChange[] = [];
    await publishCatalog(sql, await draftCode(), change => {
      said.push(change);
    });
    assert.deepEqual(said, [{
      scenes: [{ id: "cafe", from: 1, to: 2 }, { id: "taxi", from: null, to: 1 }],
      groups: { from: groups("cafe"), to: groups("taxi", "cafe") },
    }]);
  });

  await t.test("a draft the last push does not list goes out where the Debug app showed it", async () => {
    await saveDraft(sql, pkg("new-a", 1), groups("new-a"));
    await saveDraft(sql, pkg("new-b", 1), groups("new-b"));
    assert.deepEqual((await catalogFor(sql, "draft")).groups, groups("new-b", "new-a"));
    await publishCatalog(sql, await draftCode());
    assert.deepEqual((await catalogFor(sql, "published")).groups, groups("new-b", "new-a"));
    // The Debug app keeps showing it where it went out, and the next publish is not refused for it.
    const [draft, live] = [await catalogFor(sql, "draft"), await catalogFor(sql, "published")];
    assert.deepEqual(draft.groups, live.groups);
    assert.deepEqual(draft.scenes.map(s => ({ ...s, draft: false })), live.scenes.map(s => ({ ...s, draft: false })));
    await saveDraft(sql, pkg("new-b", 2), groups("new-b", "new-a"));
    await publishCatalog(sql, await draftCode());
    assert.deepEqual((await catalogFor(sql, "published")).scenes.map(s => [s.id, s.revision]), [["new-a", 1], ["new-b", 2]]);
  });

  await t.test("a push that leaves out a published scene cannot take it off the list", async () => {
    await release(pkg("new-a", 1));
    await saveDraft(sql, pkg("cafe", 1), groups("cafe"));
    await assert.rejects(publishCatalog(sql, await draftCode()),
      (error: unknown) => hasCode("unlisted")(error) && /new-a/.test((error as Error).message));
    assert.deepEqual((await catalogFor(sql, "published")).groups, groups("new-a"));
    assert.deepEqual((await releaseRows(sql)).map(r => [r.sceneId, r.status]), [["cafe", "draft"], ["new-a", "published"]]);
  });

  await t.test("one scene of an unknown format holds back the whole catalogue", async () => {
    await saveDraft(sql, pkg("cafe", 1), groups("cafe", "future"));
    await saveDraft(sql, pkg("future", 1, "future", { schemaVersion: 99 }), groups("cafe", "future"));
    await assert.rejects(publishCatalog(sql, await draftCode()), hasCode("unpublishable_schema"));
    assert.deepEqual(await ids("published"), []);
    await discardDraft(sql, "future", noRemove);
    await publishCatalog(sql, await draftCode());
    assert.deepEqual(await ids("published"), ["cafe"]);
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
    const { groups: shown, scenes } = await catalogFor(sql, "published");
    assert.deepEqual({ shown, scenes }, { shown: [], scenes: [] });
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

  await t.test("rollback refuses missing or corrupt public media without changing published state", async () => {
    await release(pkg("cafe", 1));
    await release(pkg("cafe", 2, "second"));
    const before = await catalogFor(sql, "published");
    await assert.rejects(realRollback(sql, "cafe", noUpload), /without reading/);
    assert.deepEqual(await catalogFor(sql, "published"), before);
    await assert.rejects(realRollback(sql, "cafe", noUpload, async () => { throw new Error("missing package"); }), /missing package/);
    assert.deepEqual(await catalogFor(sql, "published"), before);
    const file = contentFile(fixtureClip, "mp3");
    objects.delete(file);
    await assert.rejects(rollback(sql, "cafe", noUpload), /missing/);
    assert.deepEqual(await catalogFor(sql, "published"), before);
    objects.set(file, Buffer.from("bad"));
    await assert.rejects(rollback(sql, "cafe", noUpload), /hash differs/);
    assert.deepEqual(await catalogFor(sql, "published"), before);
    objects.set(file, fixtureClip);
    await rollback(sql, "cafe", noUpload);
    assert.equal((await published("cafe")).revision, 3);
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

  await t.test("discarding a draft removes the files only it used", async () => {
    const fresh = { name: "bye.mp3", file: `${"b".repeat(64)}.mp3`, bytes: 3 };
    await release(pkg("cafe", 1));
    const draft = pkg("cafe", 2, "第二版");
    draft.media.push(fresh);
    await saveDraft(sql, draft, groups("cafe", "taxi"));
    // Uses only the clip cafe r1 uses too.
    const taxi = pkg("taxi", 1);
    await saveDraft(sql, taxi, groups("cafe", "taxi"));
    const asked: string[][] = [];
    const remove = async (files: string[]) => { asked.push(files); };
    const own = [fresh.file, encodePackage(draft).file].sort();
    assert.deepEqual(await discardDraft(sql, "cafe", remove), { removed: own });
    assert.deepEqual(await discardDraft(sql, "taxi", remove), { removed: [encodePackage(taxi).file] });
    assert.deepEqual(asked, [own, [encodePackage(taxi).file]]);
    assert.deepEqual((await catalogFor(sql, "draft")).scenes.map(s => [s.id, s.revision, s.draft]), [["cafe", 1, undefined]]);
    await assert.rejects(discardDraft(sql, "cafe", remove), hasCode("no_draft"));
  });

  await t.test("a draft whose files could not be removed is kept", async () => {
    await saveDraft(sql, pkg("cafe", 1), groups("cafe"));
    await assert.rejects(discardDraft(sql, "cafe", async () => { throw new Error("no network"); }), /no network/);
    assert.deepEqual((await releaseRows(sql)).map(r => [r.sceneId, r.status]), [["cafe", "draft"]]);
  });

  await t.test("the pictures the apps were built with are those of the bundled scenes only", async () => {
    const image = (name: string, digit: string) => {
      const bytes = Buffer.from(digit), file = contentFile(bytes, "jpg");
      objects.set(file, bytes);
      return { name, file, bytes: bytes.length };
    };
    const cafe = pkg("cafe", 1);
    cafe.media.push(image("bg-cafe", "b"));
    await importBundled(sql, [cafe], groups("cafe"));
    const revised = pkg("cafe", 2);
    revised.media.push(image("bg-cafe-night", "c"));
    await release(revised);
    assert.deepEqual([...await bundledImages(sql)], [["bg-cafe", contentFile(Buffer.from("b"), "jpg")]]);
  });
  await t.test("protected words cannot enter schema 3, including already persisted drafts and rollback", async () => {
    const q = { id: "cafe.q", kind: "listening", goal: text(""), phrasings: [], wordReveal: "afterResolution" };
    const bad = pkg("cafe", 1, "bad", { questions: [q] });
    await assert.rejects(saveDraft(sql, bad, groups("cafe")), /wordReveal/);
    await assert.rejects(importBundled(sql, [bad], groups("cafe")), /wordReveal/);
    assert.deepEqual(await releaseRows(sql), []);
    const good = pkg("cafe", 1);
    await saveDraft(sql, good, groups("cafe"));
    const code = await draftCode();
    // Simulate an older validator storing an incompatible package without changing the catalogue metadata.
    await sql`UPDATE scene_releases SET package = ${sql.json(bad as never)} WHERE scene_id = 'cafe' AND status = 'draft'`;
    const before = await numbers();
    await assert.rejects(publishCatalog(sql, code), /wordReveal/);
    assert.deepEqual(await numbers(), before);
    assert.deepEqual(await ids("published"), []);
    assert.equal((await releaseRows(sql))[0].status, "draft");
    await sql`UPDATE scene_releases SET package = ${sql.json(good as never)} WHERE scene_id = 'cafe' AND status = 'draft'`;
    await publishCatalog(sql, code);
    await release(pkg("cafe", 2));
    await sql`UPDATE scene_releases SET package = ${sql.json(bad as never)} WHERE scene_id = 'cafe' AND revision = 1`;
    let uploaded = false;
    const prev = await numbers();
    await assert.rejects(rollback(sql, "cafe", async () => { uploaded = true; }), /wordReveal/);
    assert.equal(uploaded, false);
    assert.deepEqual(await numbers(), prev);
    assert.equal((await published("cafe")).revision, 2);
  });

  await t.test("published drafts must match persisted package metadata", async () => {
    await saveDraft(sql, pkg("cafe", 1), groups("cafe"));
    const code = await draftCode();
    const mismatch = pkg("cafe", 1, "", { schemaVersion: 4 });
    await sql`UPDATE scene_releases SET package = ${sql.json(mismatch as never)} WHERE scene_id = 'cafe' AND status = 'draft'`;
    const before = await numbers();
    await assert.rejects(publishCatalog(sql, code), /metadata differs/);
    assert.deepEqual(await numbers(), before);
    assert.deepEqual(await ids("published"), []);
  });

  await t.test("unknown schema is draft-only and schema 3 null remains compatible", async () => {
    const q = { id: "cafe.q", kind: "listening", goal: text(""), phrasings: [], wordReveal: null, wordIds: [] };
    await saveDraft(sql, pkg("cafe", 1, "", { schemaVersion: 99, questions: [q] }), groups("cafe"));
    await assert.rejects(publishCatalog(sql, await draftCode()), hasCode("unpublishable_schema"));
    await saveDraft(sql, pkg("cafe", 1, "", { questions: [q] }), groups("cafe"));
    await publishCatalog(sql, await draftCode());
    assert.deepEqual(await ids("published"), ["cafe"]);
  });

  await t.test("one unsafe legacy draft blocks the whole catalogue transaction", async () => {
    await saveDraft(sql, pkg("cafe", 1), groups("cafe", "taxi"));
    await saveDraft(sql, pkg("taxi", 1), groups("cafe", "taxi"));
    const code = await draftCode();
    const q = { id: "taxi.q", kind: "listening", goal: text(""), phrasings: [], wordReveal: "afterResolution" };
    const bad = pkg("taxi", 1, "", { questions: [q] });
    await sql`UPDATE scene_releases SET package = ${sql.json(bad as never)} WHERE scene_id = 'taxi' AND status = 'draft'`;
    const before = await numbers();
    let announced = false;
    await assert.rejects(publishCatalog(sql, code, () => { announced = true; }), /wordReveal/);
    assert.equal(announced, false);
    assert.deepEqual(await numbers(), before);
    assert.deepEqual(await ids("published"), []);
    assert.deepEqual((await releaseRows(sql)).map(row => row.status), ["draft", "draft"]);
  });

  await t.test("actual stored object must match its name and database package", async () => {
    const good = pkg("cafe", 1);
    await saveDraft(sql, good, groups("cafe"));
    const original = encodePackage(good);
    const before = await numbers();
    objects.delete(original.file);
    await assert.rejects(publishCatalog(sql, await draftCode()), /missing/);
    objects.set(original.file, Buffer.from("corrupt"));
    await assert.rejects(publishCatalog(sql, await draftCode()), /hash differs/);
    const q = { id: "cafe.q", kind: "listening", goal: text(""), phrasings: [], wordReveal: "afterResolution" };
    const bad = pkg("cafe", 1, "bad", { questions: [q] });
    const badObject = encodePackage(bad);
    objects.set(badObject.file, badObject.body);
    await sql`UPDATE scene_releases SET package_file = ${badObject.file} WHERE scene_id = 'cafe' AND status = 'draft'`;
    await assert.rejects(publishCatalog(sql, await draftCode()), /stored object differs/);
    assert.deepEqual(await numbers(), before);
    assert.deepEqual(await ids("published"), []);
  });

  await t.test("publication refuses a missing or changed media object and leaves both catalogues intact", async () => {
    const bytes = Buffer.from("clip"), file = contentFile(bytes, "mp3");
    const candidate = pkg("cafe", 1);
    candidate.media = [{ name: "clip.mp3", file, bytes: bytes.length }];
    await saveDraft(sql, candidate, groups("cafe"));
    const before = await numbers(), code = await draftCode();
    objects.delete(file);
    await assert.rejects(publishCatalog(sql, code), /missing/);
    objects.set(file, Buffer.from("wrong"));
    await assert.rejects(publishCatalog(sql, code), /hash differs/);
    assert.deepEqual(await numbers(), before);
    assert.deepEqual(await ids("published"), []);
    assert.equal((await releaseRows(sql))[0].status, "draft");
    objects.set(file, bytes);
    candidate.media[0].bytes = bytes.length + 1;
    await saveDraft(sql, candidate, groups("cafe"));
    await assert.rejects(publishCatalog(sql, await draftCode()), /size differs/);
    assert.deepEqual(await ids("published"), []);
    candidate.media[0].bytes = bytes.length;
    await saveDraft(sql, candidate, groups("cafe"));
    await publishCatalog(sql, await draftCode());
    assert.deepEqual(await ids("published"), ["cafe"]);
  });

  await t.test("publication rejects a scene whose referenced clip is absent from the media list", async () => {
    const question = { id: "cafe.q1", kind: "listening", goal: text(""), phrasings: [{ speaker: "staff", audio: "cafe.q1.mp3" }], wordIds: [] };
    const candidate = pkg("cafe", 1, "", { questions: [question] });
    candidate.media = [];
    await saveDraft(sql, candidate, groups("cafe"));
    const before = await numbers();
    await assert.rejects(publishCatalog(sql, await draftCode()), /cafe\.q1\.mp3/);
    assert.deepEqual(await numbers(), before);
    assert.deepEqual(await ids("published"), []);
  });

  await t.test("publication checks media concurrently with a bounded number of reads", async () => {
    const candidate = pkg("cafe", 1);
    candidate.media = Array.from({ length: 18 }, (_, i) => {
      const bytes = Buffer.from(`clip-${i}`), file = contentFile(bytes, "mp3");
      objects.set(file, bytes);
      return { name: `clip-${i}.mp3`, file, bytes: bytes.length };
    });
    await saveDraft(sql, candidate, groups("cafe"));
    let active = 0, maximum = 0;
    await realPublishCatalog(sql, await draftCode(), undefined, async file => {
      const bytes = objects.get(file);
      if (!bytes) throw new Error(`missing ${file}`);
      if (file.endsWith(".json")) return bytes;
      active++; maximum = Math.max(maximum, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      return bytes;
    });
    assert.ok(maximum > 1, `only ${maximum} simultaneous media reads`);
    assert.ok(maximum <= 8, `${maximum} simultaneous media reads`);
  });

  await t.test("publication waits for the failed read batch and never starts the next batch", async () => {
    const candidate = pkg("cafe", 1);
    candidate.media = Array.from({ length: 12 }, (_, i) => {
      const bytes = Buffer.from(`failure-${i}`), file = contentFile(bytes, "mp3");
      objects.set(file, bytes);
      return { name: `failure-${i}.mp3`, file, bytes: bytes.length };
    });
    await saveDraft(sql, candidate, groups("cafe"));
    const before = await numbers();
    let active = 0, started = 0;
    await assert.rejects(realPublishCatalog(sql, await draftCode(), undefined, async file => {
      const bytes = objects.get(file);
      if (!bytes) throw new Error(`missing ${file}`);
      if (file.endsWith(".json")) return bytes;
      started++; active++;
      try {
        if (file === candidate.media[0].file) throw new Error("storage failure");
        await new Promise(resolve => setTimeout(resolve, 10));
        return bytes;
      } finally { active--; }
    }), /storage failure/);
    assert.equal(started, 8);
    assert.equal(active, 0);
    assert.deepEqual(await numbers(), before);
    assert.deepEqual(await ids("published"), []);
  });

  await t.test("different JSON object key order is accepted when bytes and semantic content match", async () => {
    const candidate = pkg("cafe", 1);
    await saveDraft(sql, candidate, groups("cafe"));
    const bytes = Buffer.from(JSON.stringify({ media: candidate.media, scene: candidate.scene, packageVersion: 1 }));
    const file = `${createHash("sha256").update(bytes).digest("hex")}.json`;
    objects.set(file, bytes);
    await sql`UPDATE scene_releases SET package_file = ${file} WHERE scene_id = 'cafe' AND status = 'draft'`;
    await publishCatalog(sql, await draftCode());
    assert.deepEqual(await ids("published"), ["cafe"]);
  });

  await t.test("stalled public package read rolls back without publishing", async () => {
    await saveDraft(sql, pkg("cafe", 1), groups("cafe"));
    const code = await draftCode();
    const before = await numbers();
    const stalled: typeof fetch = async () => new Promise(() => {});
    await assert.rejects(realPublishCatalog(sql, code, undefined,
      async () => readPublicSceneObject("https://example.invalid/object", stalled, 20)), /timed out/);
    assert.deepEqual(await numbers(), before);
    assert.deepEqual(await ids("published"), []);
    assert.equal((await releaseRows(sql))[0].status, "draft");
  });

});
