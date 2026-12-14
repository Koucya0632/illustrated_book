import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import scenesCopy from "../data/scene-walk/scenes.json";
import { localized, partnerOf, routeOf, sceneById, walkSceneOf, type WalkScene } from "../lib/scene-walk/content";
import type { RawScene } from "../lib/scenes/package";

test("the copy has the released konbini scene with both routes", () => {
  const scene = sceneById("konbini-checkout")!;
  assert.equal(scene.revision, 1);
  assert.equal(scene.access, "free");
  assert.deepEqual(scene.routes.map((r) => r.id), ["bento", "alcohol"]);
  assert.deepEqual(routeOf(scene, "bento")!.questions, [
    "konbini-checkout.heat", "konbini-checkout.bag", "konbini-checkout.utensils",
    "konbini-checkout.point-card", "konbini-checkout.payment"]);
});

test("every released scene: route questions exist and listening questions have a spoken line", () => {
  const scenes = scenesCopy.scenes as WalkScene[];
  assert.equal(scenes.length, 22);
  for (const scene of scenes) {
    const ids = new Set(scene.questions.map((q) => q.id));
    for (const route of scene.routes) {
      for (const id of route.questions) assert.ok(ids.has(id), `${scene.id}/${route.id}: ${id}`);
    }
    for (const q of scene.questions.filter((q) => q.kind === "listening")) {
      assert.ok(q.lines.some((l) => l.speaker !== "screen"), `${q.id} has no spoken line`);
    }
  }
});

test("walkSceneOf reads an app's scene the way the copy was made", () => {
  const raw = JSON.parse(readFileSync("tests/fixtures/scenes/konbini-checkout.json", "utf8")) as RawScene;
  assert.deepEqual(walkSceneOf(raw), sceneById("konbini-checkout"));
  assert.equal(walkSceneOf({ ...raw, destination: "australia" }).destination, "australia");
});

test("a scene with no stage is one route through all its questions", () => {
  const raw = JSON.parse(readFileSync("tests/fixtures/scenes/konbini-checkout.json", "utf8")) as RawScene;
  const scene = walkSceneOf({ ...raw, stage: null });
  assert.deepEqual(scene.routes, [{ id: "all", title: raw.title, intent: raw.summary, questions: raw.questions.map(q => q.id) }]);
  assert.ok(scene.questions.every(q => q.replies.length === 0));
});

test("unknown or unreleased scene ids give null", () => assert.equal(sceneById("nope"), null));

test("partner: konbini is the clerk, the post office is staff", () => {
  assert.equal(partnerOf(sceneById("konbini-checkout")!), "clerk");
  assert.equal(partnerOf(sceneById("post-office")!), "staff");
});

test("localized: ja falls back to en, then zh-Hant", () => {
  assert.equal(localized({ "zh-Hant": "甲", "zh-Hans": "甲", en: "A" }, "ja"), "A");
  assert.equal(localized({ "zh-Hant": "甲", "zh-Hans": "甲" }, "en"), "甲");
});
