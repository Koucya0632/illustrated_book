import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import postgres from "postgres";
import { readScene } from "../lib/scenes/source-dir";
import { uploadScenes, type SceneStorage } from "../lib/scenes/push";
import { catalogFor, importBundled, publishCatalog, rollback, saveDraft } from "../lib/scenes/releases";
import { migrateSceneReleaseSchema } from "../lib/scenes/schema";
import type { ScenePackage } from "../lib/scenes/package";

const databaseUrl = process.env.CREDIT_TEST_DATABASE_URL;
const fixture = join(process.cwd(), "tests/fixtures/airport-bus-media");
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const label = { "zh-Hant": "交通", "zh-Hans": "交通", en: "Transport" };
const groups = [{ id: "transport", title: label, scenes: ["airport-bus"] }];

test("same logical p2 names retain revision-specific audio through publication and rollback", { skip: !databaseUrl }, async () => {
  const sql = postgres(databaseUrl!, { max: 2, onnotice: () => {} });
  const root = mkdtempSync(join(tmpdir(), "tuji-airport-media-"));
  const objects = new Map<string, Buffer>();
  const storage: SceneStorage = {
    stored: async () => new Set(objects.keys()),
    put: async (file, bytes) => { assert.equal(objects.has(file), false); objects.set(file, bytes); },
  };
  const read = async (file: string) => {
    const bytes = objects.get(file);
    if (!bytes) throw new Error(`missing object ${file}`);
    return bytes;
  };
  try {
    await sql.unsafe("DROP TABLE IF EXISTS scene_releases, scene_index");
    await migrateSceneReleaseSchema(sql);
    const evidenceBytes = readFileSync(join(fixture, "evidence.json"));
    assert.equal(sha(evidenceBytes), "3d30f31034b5001d4c659b918c8a3062f60e5462a906ed6b585f876d975db152");
    const evidence = JSON.parse(evidenceBytes.toString()) as { source_audio: Record<string, string>; output_audio: Record<string, string> };
    async function prepare(which: "old" | "stable", revision: number, diagnosticWords = false) {
      const data = readFileSync(join(fixture, `${which}.json`));
      assert.equal(sha(data), which === "old" ? "974dc67de51324576b624dea922f65c016b543ace943e1b1a282d2b73ddacfaf" : "13b29d0a2f8e46a6b8f3f9c8674666f257b8cf393b10f089aadd8bae731039b1");
      const scene = JSON.parse(data.toString());
      scene.revision = revision; // Separate synthetic releases; source drafts remain untouched.
      if (diagnosticWords) for (const question of scene.questions) question.wordIds = [];
      const dir = join(root, which, "scenes");
      mkdirSync(join(dir, "audio"), { recursive: true });
      writeFileSync(join(dir, "airport-bus.json"), JSON.stringify(scene));
      for (const q of scene.questions) {
        for (const name of [...q.phrasings.map((p: { audio?: string }) => p.audio), q.response?.audio].filter(Boolean) as string[]) {
          const p2 = name.endsWith(".p2.mp3");
          const bytes = p2 ? readFileSync(join(fixture, which, name)) : Buffer.from(`synthetic non-p2 ${name}`);
          if (p2) assert.equal(sha(bytes), (which === "old" ? evidence.source_audio : evidence.output_audio)[name]);
          writeFileSync(join(dir, "audio", name), bytes);
        }
      }
      return readScene(join(root, which), "scenes", "airport-bus", null);
    }
    const incomplete = await prepare("old", 1);
    await assert.rejects(importBundled(sql, [incomplete.pkg], groups), /schema 3.*wordIds/i);
    assert.equal((await catalogFor(sql, "published")).scenes.length, 0);
    await uploadScenes(storage, [incomplete]);
    await saveDraft(sql, incomplete.pkg, groups);
    await assert.rejects(publishCatalog(sql, (await catalogFor(sql, "draft")).code!, undefined, read), /schema 3.*wordIds/i);
    assert.equal((await catalogFor(sql, "published")).scenes.length, 0);
    // Only structural placeholders for this isolated media test, not a content decision.
    const old = await prepare("old", 1, true);
    const stable = await prepare("stable", 2, true);
    const names = old.pkg.media.filter(m => m.name.endsWith(".p2.mp3")).map(m => m.name).sort();
    assert.equal(names.length, 6);
    const mapping = (pkg: ScenePackage) => Object.fromEntries(names.map(name => [name, pkg.media.find(m => m.name === name)!.file]));
    const original = mapping(old.pkg), replacement = mapping(stable.pkg);
    for (const name of names) assert.notEqual(original[name], replacement[name]);
    async function publish(input: typeof old) {
      await uploadScenes(storage, [input]);
      await saveDraft(sql, input.pkg, groups);
      const code = (await catalogFor(sql, "draft")).code!;
      await publishCatalog(sql, code, undefined, read);
    }
    async function publishedPackage() {
      const entry = (await catalogFor(sql, "published")).scenes.find(s => s.id === "airport-bus")!;
      return JSON.parse((await read(entry.package)).toString()) as ScenePackage;
    }
    await publish(old);
    assert.deepEqual(mapping(await publishedPackage()), original);
    await publish(stable);
    assert.deepEqual(mapping(await publishedPackage()), replacement);
    // Simulate an older stored version without wordIds; never upload its rollback package.
    await sql`UPDATE scene_releases SET package = ${sql.json(incomplete.pkg as never)}
      WHERE scene_id = 'airport-bus' AND revision = 1`;
    let uploaded = false;
    await assert.rejects(rollback(sql, "airport-bus", async () => { uploaded = true; }, read), /schema 3.*wordIds/i);
    assert.equal(uploaded, false);
    assert.deepEqual(mapping(await publishedPackage()), replacement);
    await sql`UPDATE scene_releases SET package = ${sql.json(old.pkg as never)}
      WHERE scene_id = 'airport-bus' AND revision = 1`;
    const oldFile = original[names[0]];
    const retained = await read(oldFile);
    objects.set(oldFile, Buffer.from("corrupt synthetic storage object"));
    await assert.rejects(
      rollback(sql, "airport-bus", async pkg => { await uploadScenes(storage, [{ pkg, files: new Map() }]); }, read),
      /hash differs/,
    );
    assert.deepEqual(mapping(await publishedPackage()), replacement);
    objects.set(oldFile, retained);
    const result = await rollback(sql, "airport-bus", async pkg => { await uploadScenes(storage, [{ pkg, files: new Map() }]); }, read);
    assert.deepEqual(result, { revision: 3, restoredFrom: 1 });
    assert.deepEqual(mapping(await publishedPackage()), original);
    for (const name of names) {
      assert.equal(sha(await read(original[name])), original[name].slice(0, 64));
      assert.equal(sha(await read(replacement[name])), replacement[name].slice(0, 64));
    }
  } finally {
    await sql.end();
    rmSync(root, { recursive: true, force: true });
  }
});
