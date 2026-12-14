import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { contentFile, encodePackage, mediaNamesOf, shortCode, withRevision, type RawScene } from "../lib/scenes/package";

const konbini = JSON.parse(readFileSync("tests/fixtures/scenes/konbini-checkout.json", "utf8")) as RawScene;
const copy = () => structuredClone(konbini);

test("a scene names every clip and picture it uses, once", () => {
  const { audio, images } = mediaNamesOf(konbini);
  assert.ok(images.includes("bg-konbini-register"));
  // A prop on the counter, and one a reply brings out.
  assert.ok(images.includes("prop-bento"));
  assert.ok(images.includes("prop-bag"));
  for (const question of konbini.questions) {
    for (const phrasing of question.phrasings) if (phrasing.audio) assert.ok(audio.includes(phrasing.audio), phrasing.audio);
    if (question.response?.audio) assert.ok(audio.includes(question.response.audio));
  }
  for (const names of [audio, images]) {
    assert.equal(new Set(names).size, names.length);
    assert.deepEqual(names, [...names].sort());
  }
});

test("a staged reply's clip is named by its words, the way the apps name it", () => { // お願いします
  const { audio } = mediaNamesOf(konbini);
  assert.ok(audio.includes("reply-c5c3df248eaa.mp3"));
});

test("a reply that is done rather than said has no clip", () => {
  const scene = copy();
  const id = Object.keys(scene.stage!.steps)[0];
  scene.stage!.steps[id].replies = [{ text: "カードを出す", meaning: scene.title, fits: true, says: false }];
  const before = mediaNamesOf(scene).audio.length;
  scene.stage!.steps[id].replies = [];
  assert.equal(mediaNamesOf(scene).audio.length, before);
});

test("a scene with no stage has no pictures", () => {
  const scene = copy();
  delete scene.stage;
  assert.deepEqual(mediaNamesOf(scene).images, []);
  assert.ok(mediaNamesOf(scene).audio.length > 0);
});

test("a file is named by its bytes", () => {
  const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  assert.equal(contentFile(Buffer.alloc(0), "mp3"), `${empty}.mp3`);
});

test("the package is named by its bytes, and a new revision changes the name", () => {
  const pkg = { packageVersion: 1 as const, scene: copy(), media: [] };
  const one = encodePackage(pkg);
  const two = encodePackage(withRevision(pkg, 2));
  assert.match(one.file, /^[0-9a-f]{64}\.json$/);
  assert.equal(contentFile(one.body, "json"), one.file);
  assert.notEqual(one.file, two.file);
  assert.equal(JSON.parse(two.body.toString()).scene.revision, 2);
  assert.equal(pkg.scene.revision, 1);
  assert.equal(shortCode(one.file), one.file.slice(0, 8));
});
