import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import sharp from "sharp";
import { contentFile, type RawScene, type ScenePackage } from "../lib/scenes/package";
import { pushScenes, type PushDependencies } from "../lib/scenes/push";
import type { SceneGroup } from "../lib/scenes/releases";
import { checkSources, readGroups, readScene } from "../lib/scenes/source-dir";

const label = { "zh-Hant": "包裹", "zh-Hans": "包裹", en: "Parcel" };
const backdrop = { focus: [0.5, 0.4], spots: [[0.5, 0.7]], propWidth: 0.24, counterEdge: 0.6 };
const source = "自己拍的";
const text = { "zh-Hant": "郵局", "zh-Hans": "邮局", en: "Post office" };
const groups: SceneGroup[] = [{ id: "services", title: text, scenes: ["post"] }];

const scene = (change: Partial<RawScene> = {}): RawScene => ({
  schemaVersion: 3, id: "post", revision: 1, destination: "japan", access: "free", title: text, summary: text,
  questions: [{ id: "post.q1", kind: "listening", goal: text, phrasings: [{ speaker: "staff", text: "はい", audio: "post.q1.p1.mp3" }] }],
  stage: { steps: { "post.q1": { background: "bg-post", props: ["prop-parcel"] } } },
  ...change,
});
const picture = async (width: number, height: number, background = "#336699") =>
  await sharp({ create: { width, height, channels: 3, background } }).jpeg().toBuffer();

/** A tuji-ios with one 場面 in it: one clip, a new photo and a prop the app was built with. */
let ios: string;
const write = (path: string, body: string | Buffer) => {
  mkdirSync(dirname(join(ios, path)), { recursive: true });
  writeFileSync(join(ios, path), body);
};
const bundled = () => new Map([["prop-parcel", contentFile(readFileSync(join(ios, "Tuji/Assets.xcassets/Scenes/prop-parcel.imageset/prop-parcel.png")), "png")]]);

beforeEach(async () => {
  ios = mkdtempSync(join(tmpdir(), "scene-source-"));
  write("scenes/post.json", JSON.stringify(scene()));
  write("scenes/index.json", JSON.stringify({ groups, released: [] }));
  write("scenes/audio/post.q1.p1.mp3", "a clip");
  write("scenes/images/bg-post.jpg", await picture(200, 300));
  write("scenes/images/index.json", JSON.stringify({ "bg-post": { backdrop, source } }));
  write("Tuji/Assets.xcassets/Scenes/prop-parcel.imageset/prop-parcel.png", await sharp({ create: { width: 10, height: 10, channels: 3, background: "red" } }).png().toBuffer());
  write("Tuji/Assets.xcassets/Scenes/prop-parcel.imageset/Contents.json", "{}");
  for (const script of ["validate-scenes", "check-word-ids", "generate-scene-audio"]) {
    write(`scripts/scenes/${script}.mjs`, `console.log("ok ${script}", process.argv.slice(2).join(" "));`);
  }
});
afterEach(() => rmSync(ios, { recursive: true, force: true }));

test("a scene is read with every file it names", async () => {
  const { pkg, files } = await readScene(ios, "scenes", "post", bundled());
  assert.equal(pkg.packageVersion, 1);
  assert.deepEqual(pkg.scene, scene());
  assert.deepEqual(pkg.media.map(m => m.name), ["post.q1.p1.mp3", "bg-post", "prop-parcel"]);
  for (const media of pkg.media) {
    const bytes = files.get(media.file)!;
    assert.equal(bytes.length, media.bytes);
    assert.equal(contentFile(bytes, media.file.split(".")[1]), media.file);
  }
  // The apps know where things are in the pictures they were built with.
  assert.deepEqual(pkg.media.map(m => m.backdrop ?? null), [null, backdrop, null]);
  assert.deepEqual(pkg.media.map(m => m.label ?? null), [null, null, null]);
});

test("a missing clip or picture is named", async () => {
  write("scenes/post.json", JSON.stringify(scene({
    questions: [{ ...scene().questions[0], response: { text: "はい", audio: "post.q1.response.mp3" } }],
  })));
  await assert.rejects(readScene(ios, "scenes", "post", bundled()), /post\.q1\.response\.mp3/);
  write("scenes/post.json", JSON.stringify(scene({ stage: { steps: { "post.q1": { background: "bg-nowhere" } } } })));
  await assert.rejects(readScene(ios, "scenes", "post", bundled()), /bg-nowhere/);
});

test("a new photo needs to say where things stand in it, a new prop what it is", async () => {
  write("scenes/images/index.json", "{}");
  await assert.rejects(readScene(ios, "scenes", "post", bundled()), /bg-post.*backdrop/);
  write("scenes/images/index.json", JSON.stringify({ "bg-post": { backdrop: { ...backdrop, focus: [50, 40] }, source } }));
  await assert.rejects(readScene(ios, "scenes", "post", bundled()), /bg-post.*backdrop/);
  write("scenes/images/index.json", JSON.stringify({ "bg-post": { backdrop, source } }));
  // The same prop, for apps built without it.
  await assert.rejects(readScene(ios, "scenes", "post", new Map()), /prop-parcel.*label/);
  write("scenes/images/index.json", JSON.stringify({ "bg-post": { backdrop, source }, "prop-parcel": { label, source } }));
  const { pkg } = await readScene(ios, "scenes", "post", new Map());
  assert.deepEqual(pkg.media.at(-1)!.label, label);
});

test("a new picture without a licence source is not pushed", async () => {
  for (const note of [{ backdrop }, { backdrop, source: "  " }, { backdrop, source: 1 }]) {
    write("scenes/images/index.json", JSON.stringify({ "bg-post": note }));
    await assert.rejects(readScene(ios, "scenes", "post", bundled()), /bg-post.*source/, JSON.stringify(note));
  }
  // The pictures the apps were built with need none.
  write("scenes/images/index.json", JSON.stringify({ "bg-post": { backdrop, source } }));
  const { pkg } = await readScene(ios, "scenes", "post", bundled());
  assert.equal(pkg.media.some(m => "source" in m), false);
});

test("a photo that is not 2:3 is refused", async () => {
  write("scenes/images/bg-post.jpg", await picture(300, 300));
  await assert.rejects(readScene(ios, "scenes", "post", bundled()), /bg-post.*2:3/);
});

test("a new image used both as a background and prop needs both position data and an accessible label", async () => {
  for (const step of [
    { background: "bg-post", props: ["bg-post"] },
    { background: "bg-post", replies: [{ text: "action", meaning: text, fits: true, says: false, show: ["bg-post"] }] },
  ]) {
    write("scenes/post.json", JSON.stringify(scene({ stage: { steps: { "post.q1": step } } })));
    write("scenes/images/index.json", JSON.stringify({ "bg-post": { backdrop, source } }));
    await assert.rejects(readScene(ios, "scenes", "post", bundled()), /bg-post.*label/);
    write("scenes/images/index.json", JSON.stringify({ "bg-post": { backdrop, label, source } }));
    const { pkg } = await readScene(ios, "scenes", "post", bundled());
    const image = pkg.media.find(item => item.name === "bg-post");
    assert.deepEqual(image?.backdrop, backdrop);
    assert.deepEqual(image?.label, label);
  }
});

test("a new picture's bytes must match its file extension", async () => {
  const png = await sharp({ create: { width: 200, height: 300, channels: 3, background: "white" } }).png().toBuffer();
  write("scenes/images/bg-post.jpg", png);
  await assert.rejects(readScene(ios, "scenes", "post", bundled()), /bg-post.*format/);
});

test("a bundled picture's name cannot carry new bytes", async () => {
  write("scenes/images/prop-parcel.png", "a redrawn prop");
  await assert.rejects(readScene(ios, "scenes", "post", bundled()), /prop-parcel.*檔名/);
});

test("the bundled scenes are read without notes on their pictures", async () => {
  write("Tuji/Resources/Scenes/post.json", JSON.stringify(scene()));
  write("Tuji/Resources/Scenes/audio/post.q1.p1.mp3", "a clip");
  write("Tuji/Assets.xcassets/bg-post.imageset/bg-post.jpg", await picture(200, 300));
  const { pkg } = await readScene(ios, "Tuji/Resources/Scenes", "post", null);
  assert.deepEqual(pkg.media.map(m => m.name), ["post.q1.p1.mp3", "bg-post", "prop-parcel"]);
});

test("a name that leaves the folder is refused", async () => {
  write("secret.mp3", "not a clip");
  write("scenes/post.json", JSON.stringify(scene({
    questions: [{ ...scene().questions[0], phrasings: [{ speaker: "staff", text: "はい", audio: "../../secret.mp3" }] }],
  })));
  await assert.rejects(readScene(ios, "scenes", "post", bundled()), /secret\.mp3/);
  await assert.rejects(readScene(ios, "scenes", "../secret", bundled()), /secret/);
});

test("the groups come from the folder's index", () => {
  assert.deepEqual(readGroups(ios, "scenes"), groups);
});

/** Storage and the database, remembered. */
function fakes(options: { stored?: string[]; next?: number } = {}) {
  const uploaded: { file: string; contentType: string }[] = [];
  const saved: { pkg: ScenePackage; groups: SceneGroup[] | null; uploadedBefore: number }[] = [];
  const deps: PushDependencies = {
    check: checkSources,
    bundledImages: async () => bundled(),
    nextRevision: async () => options.next ?? 1,
    saveDraft: async (pkg, list) => {
      saved.push({ pkg, groups: list, uploadedBefore: uploaded.length });
      return { code: "1a2b3c4d" };
    },
    storage: {
      stored: async () => new Set([...options.stored ?? [], ...uploaded.map(u => u.file)]),
      put: async (file, _bytes, contentType) => { uploaded.push({ file, contentType }); },
    },
  };
  return { deps, uploaded, saved };
}

test("push uploads every file, the 場面檔 last, and only then saves the draft", async () => {
  const { deps, uploaded, saved } = fakes();
  assert.deepEqual(await pushScenes(deps, ios, ["post"]), [{ id: "post", revision: 1, code: "1a2b3c4d" }]);
  assert.deepEqual(uploaded.map(u => u.contentType).sort(), ["application/json", "audio/mpeg", "image/jpeg", "image/png"]);
  assert.equal(uploaded.at(-1)!.contentType, "application/json");
  assert.deepEqual(saved.map(s => [s.pkg.scene.id, s.groups, s.uploadedBefore]), [["post", groups, 4]]);
});

test("push sends only what storage does not have", async () => {
  const clip = contentFile(Buffer.from("a clip"), "mp3");
  const { deps, uploaded } = fakes({ stored: [clip] });
  await pushScenes(deps, ios, ["post"]);
  assert.equal(uploaded.length, 3);
  assert.ok(uploaded.every(u => u.file !== clip));
});

test("a file a discard removes while push uploads is put back once the draft is saved", async () => {
  const clip = contentFile(Buffer.from("a clip"), "mp3");
  const { deps } = fakes();
  const storage = new Set([clip]);
  let lists = 0;
  deps.storage = {
    stored: async () => {
      const now = new Set(storage);
      // Another draft that used the clip is discarded just after push looked.
      if (lists++ === 0) storage.delete(clip);
      return now;
    },
    put: async file => { storage.add(file); },
  };
  let saved: ScenePackage | undefined;
  const save = deps.saveDraft;
  deps.saveDraft = async (pkg, list) => { saved = pkg; return await save(pkg, list); };
  await pushScenes(deps, ios, ["post"]);
  for (const media of saved!.media) assert.ok(storage.has(media.file), `${media.name} is not in storage`);
});

test("push stops when a line was changed without its clip", async () => {
  write("scripts/scenes/generate-scene-audio.mjs", `
    if (!process.argv.includes("--check")) throw new Error("push must only check");
    console.error("changed  post.q1.p1.mp3  はい"); process.exit(1);`);
  const { deps, uploaded, saved } = fakes();
  await assert.rejects(pushScenes(deps, ios, ["post"]), /post\.q1\.p1\.mp3/);
  assert.deepEqual([uploaded, saved], [[], []]);
});

test("push stops before uploading when the number is not the next one, or the scene is in no group", async () => {
  const numbered = fakes({ next: 2 });
  await assert.rejects(pushScenes(numbered.deps, ios, ["post"]), /post.*\b2\b/);
  assert.deepEqual([numbered.uploaded, numbered.saved], [[], []]);
  write("scenes/index.json", JSON.stringify({ groups: [{ ...groups[0], scenes: [] }], released: [] }));
  const unlisted = fakes();
  await assert.rejects(pushScenes(unlisted.deps, ios, ["post"]), /post.*index\.json/);
  assert.deepEqual([unlisted.uploaded, unlisted.saved], [[], []]);
});

test("push reads every scene before it uploads any", async () => {
  write("scenes/index.json", JSON.stringify({ groups: [{ ...groups[0], scenes: ["post", "broken"] }], released: [] }));
  write("scenes/broken.json", JSON.stringify(scene({ id: "broken", stage: { steps: { a: { background: "bg-nowhere" } } } })));
  const { deps, uploaded, saved } = fakes();
  await assert.rejects(pushScenes(deps, ios, ["post", "broken"]), /bg-nowhere/);
  assert.deepEqual([uploaded, saved], [[], []]);
});

test("push refuses protected-word fields in schema 3 even when an old checkout validator passes", async () => {
  const q = { ...scene().questions[0], wordReveal: "afterResolution" };
  write("scenes/post.json", JSON.stringify(scene({ questions: [q] })));
  const { deps, uploaded, saved } = fakes();
  await assert.rejects(pushScenes(deps, ios, ["post"]), /wordReveal/);
  assert.equal(uploaded.length, 0);
  assert.equal(saved.length, 0);
});

test("a null wordReveal keeps schema 3 compatibility and schema 99 remains a draft candidate", async () => {
  const q = { ...scene().questions[0], wordReveal: null };
  for (const version of [3, 99]) {
    write("scenes/post.json", JSON.stringify(scene({ schemaVersion: version, questions: [q] })));
    assert.equal((await readScene(ios, "scenes", "post", bundled())).pkg.scene.schemaVersion, version);
  }
});

test("schema 3 cannot silently accept known schema 4-only fields", async () => {
  const base = scene().questions[0];
  const changes = [
    { beforeQuestion: text }, { safetyAfterAttempt: text }, { response: { text: "old", action: text } },
    { response: { text: "old", answer: text } },
    { phrasings: [{ speaker: "driver" }] }, { phrasings: [{ speaker: "screen", screen: { interaction: "read-only" } }] },
    { phrasings: [{ speaker: "screen", screen: { choiceOrder: ["a"] } }] },
  ];
  for (const change of changes) {
    write("scenes/post.json", JSON.stringify(scene({ questions: [{ ...base, ...change }] })));
    const { deps, uploaded } = fakes();
    await assert.rejects(pushScenes(deps, ios, ["post"]), /requires schema 4/);
    assert.equal(uploaded.length, 0);
  }
});

test("schema 4 protected screen needs localized context; unknown formats stay draftable", async () => {
  const base = { ...scene().questions[0], kind: "screen", wordReveal: "afterResolution" };
  write("scenes/post.json", JSON.stringify(scene({ schemaVersion: 4, questions: [base] })));
  await assert.rejects(readScene(ios, "scenes", "post", bundled()), /beforeQuestion/);
  const withContext = { ...base, beforeQuestion: text };
  write("scenes/post.json", JSON.stringify(scene({ schemaVersion: 4, questions: [withContext] })));
  await readScene(ios, "scenes", "post", bundled());
  write("scenes/post.json", JSON.stringify(scene({ schemaVersion: 99, questions: [base] })));
  assert.equal((await readScene(ios, "scenes", "post", bundled())).pkg.scene.schemaVersion, 99);
});

test("schema 4 wordReveal accepts only afterResolution and schema 3 accepts explicit null fields", async () => {
  const plain = scene().questions[0];
  const nullFields = { ...plain, wordReveal: null, beforeQuestion: null, safetyAfterAttempt: null,
    response: { text: "old", action: null },
    phrasings: [{ ...plain.phrasings[0], screen: { interaction: null, choiceOrder: null } }] };
  write("scenes/post.json", JSON.stringify(scene({ questions: [nullFields] })));
  await readScene(ios, "scenes", "post", bundled());
  for (const value of ["beforeResolution", false, 0]) {
    const question = { ...plain, wordReveal: value };
    write("scenes/post.json", JSON.stringify(scene({ schemaVersion: 4, questions: [question] })));
    await assert.rejects(readScene(ios, "scenes", "post", bundled()), /wordReveal/);
  }
  const future = { ...plain, wordReveal: "afterResolution", phrasings: [{ speaker: "future-speaker" }] };
  write("scenes/post.json", JSON.stringify(scene({ schemaVersion: 99, questions: [future] })));
  await readScene(ios, "scenes", "post", bundled());
});
