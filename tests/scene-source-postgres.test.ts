import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import postgres from "postgres";
import { sceneById } from "../lib/scene-walk/content";
import { createSceneSource } from "../lib/scene-walk/scene-source";
import { encodePackage, type RawScene } from "../lib/scenes/package";
import { publishedPackage } from "./fixtures/scenes/published-package";
import { catalogFor, publishCatalog, rollback as realRollback, saveDraft } from "../lib/scenes/releases";
import { migrateSceneReleaseSchema } from "../lib/scenes/schema";

const rollback: typeof realRollback = async (db, id, upload) => {
  let readObject: ((file: string) => Promise<Buffer>) | undefined;
  return realRollback(db, id, async pkg => {
    await upload(pkg);
    const encoded = encodePackage(pkg);
    const fixture = publishedPackage(pkg.scene);
    readObject = file => file === encoded.file ? Promise.resolve(encoded.body) : fixture.readObject(file);
  }, file => {
    if (!readObject) throw new Error("package not uploaded");
    return readObject(file);
  });
};

const databaseUrl = process.env.CREDIT_TEST_DATABASE_URL;
const raw = JSON.parse(readFileSync("tests/fixtures/scenes/konbini-checkout.json", "utf8")) as RawScene;

test("where a walk's scene comes from", { skip: !databaseUrl }, async t => {
  const queries: string[] = [];
  const sql = postgres(databaseUrl!, { max: 4, onnotice: () => {}, debug: (_connection, query) => { queries.push(query); } });
  const bodiesRead = () => queries.filter(query => query.includes("package -> 'scene'")).length;
  const release = async (revision: number, title: string, id = raw.id) => {
    const scene = { ...raw, id, revision, title: { "zh-Hant": title, "zh-Hans": title } };
    const { candidate, readObject } = publishedPackage(scene);
    await saveDraft(sql, candidate, [{ id: "town", title: raw.title, scenes: [...new Set([raw.id, id])] }]);
    await publishCatalog(sql, (await catalogFor(sql, "draft")).code!, undefined, readObject);
  };
  const title = async (scene: Promise<{ title: { "zh-Hant": string } } | null>) => (await scene)?.title["zh-Hant"] ?? null;

  t.after(() => sql.end());
  t.beforeEach(async () => {
    await sql.unsafe("DROP TABLE IF EXISTS scene_releases, scene_index");
    await migrateSceneReleaseSchema(sql);
    queries.length = 0;
  });

  await t.test("a scene nobody has released comes from the copy, at the copy's version only", async () => {
    const source = createSceneSource(sql);
    assert.deepEqual(await source.current("konbini-checkout"), sceneById("konbini-checkout"));
    assert.deepEqual(await source.at("konbini-checkout", 1), sceneById("konbini-checkout"));
    assert.equal(await source.at("konbini-checkout", 2), null);
    assert.equal(await source.current("nope"), null);
  });

  await t.test("a draft is not for anyone's walk", async () => {
    await saveDraft(sql, { packageVersion: 1, scene: { ...raw, id: "new-scene" }, media: [] }, []);
    assert.equal(await createSceneSource(sql).current("new-scene"), null);
  });

  await t.test("the published version is read, and its body only once", async () => {
    await release(1, "第一版");
    const source = createSceneSource(sql, { now: () => Date.now() * 1000 });
    assert.equal(await title(source.current(raw.id)), "第一版");
    await Promise.all([source.current(raw.id), source.at(raw.id, 1), source.at(raw.id, null)]);
    assert.equal(bodiesRead(), 1);
  });

  await t.test("a new version shows after a minute, and the one before it stays readable", async () => {
    let now = 0;
    const source = createSceneSource(sql, { now: () => now });
    await release(1, "第一版");
    assert.equal(await title(source.current(raw.id)), "第一版");
    await release(2, "第二版");
    now = 59_000;
    assert.equal(await title(source.current(raw.id)), "第一版");
    now = 61_000;
    assert.equal(await title(source.current(raw.id)), "第二版");
    assert.equal(await title(source.at(raw.id, 1)), "第一版");
  });

  await t.test("a version rolled back as bad is still the one its phone plays", async () => {
    await release(1, "第一版");
    await release(2, "壞掉的");
    await rollback(sql, raw.id, async () => {});
    const source = createSceneSource(sql);
    const played = async (revision: number | null) => {
      const scene = await source.at(raw.id, revision);
      return [scene!.revision, scene!.title["zh-Hant"]];
    };
    assert.deepEqual(await played(2), [2, "壞掉的"]);
    assert.deepEqual(await played(1), [1, "第一版"]);
    assert.deepEqual(await played(3), [3, "第一版"]);
    assert.deepEqual(await played(null), [3, "第一版"]);
  });

  await t.test("a version this server never had is refused, not swapped", async () => {
    await release(1, "第一版");
    await release(2, "第二版");
    const source = createSceneSource(sql, { now: () => 0 });
    assert.equal(await source.at(raw.id, 9), null);
    assert.equal(await title(source.at(raw.id, 2)), "第二版");
  });

  await t.test("a version published a moment ago is known as soon as an app names it", async () => {
    const source = createSceneSource(sql, { now: () => 0 });
    await release(1, "第一版");
    assert.equal(await title(source.at(raw.id, 1)), "第一版");
    await release(2, "第二版");
    assert.equal(await title(source.at(raw.id, 2)), "第二版");
    await release(1, "新場面", "new-scene");
    assert.equal(await title(source.at("new-scene", 1)), "新場面");
  });

  await t.test("a withdrawn scene is not published, even one the copy has, but its version can still be played", async () => {
    await release(1, "第一版");
    await rollback(sql, raw.id, async () => {});
    const source = createSceneSource(sql);
    assert.equal(await source.current(raw.id), null);
    assert.equal(await title(source.at(raw.id, 1)), "第一版");
  });

  await t.test("a failed look at the database is not remembered", async () => {
    await release(1, "第一版");
    let down = true;
    const flaky = ((...args: Parameters<typeof sql>) => {
      if (down) throw new Error("connection lost");
      return sql(...args);
    }) as unknown as typeof sql;
    const source = createSceneSource(flaky);
    await assert.rejects(source.current(raw.id), /connection lost/);
    down = false;
    assert.equal(await title(source.current(raw.id)), "第一版");
  });
});
