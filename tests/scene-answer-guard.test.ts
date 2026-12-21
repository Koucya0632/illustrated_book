import assert from "node:assert/strict";
import test from "node:test";
import { checkWordReveal } from "../lib/scenes/word-reveal-guard";
import type { RawScene } from "../lib/scenes/package";

const answer = { "zh-Hant": "1,500 円", "zh-Hans": "1,500 日元", en: "¥1,500" };
const context = { "zh-Hant": "閱讀畫面", "zh-Hans": "阅读屏幕", en: "Read the screen" };
function valid() {
  return { schemaVersion: 4, destination: "japan", questions: [{ id: "q", kind: "screen", wordReveal: "afterResolution", beforeQuestion: context,
    phrasings: [{ screen: { interaction: "read-only", heading: "Screen", buttons: [], choiceOrder: ["a", "b"] } }], choices: [{ id: "a", correct: true, text: answer }, { id: "b", correct: false, text: context }], response: { answer } }] };
}
function check(value: unknown) { checkWordReveal(value as RawScene); }
test("localized answer is accepted only under the protected answer contract", () => {
  check(valid());
  const cases: ((q: any, scene: any) => void)[] = [
    q => { q.wordReveal = null; }, q => { q.beforeQuestion = null; }, q => { q.kind = "listening"; },
    q => { q.phrasings = []; }, q => { q.phrasings[0].screen.interaction = "context-only"; },
    q => { q.phrasings[0].screen.heading = " "; }, q => { q.phrasings[0].screen.buttons = [{ text: "button" }]; },
    q => { q.phrasings[0].screen.choiceOrder = ["a", "a"]; }, q => { q.choices[1].id = "a"; },
    (q, s) => { s.stage = { steps: { q: { machine: {} } } }; },
    q => { q.response.answer = { ...answer, en: "wrong" }; }, q => { q.response.answer = { ...answer, en: " " }; },
    q => { q.response.action = answer; }, q => { q.response.text = ""; }, q => { q.response.audio = "line.mp3"; },
    q => { q.response.voice = "voice"; }, q => { q.choices[1].correct = true; }, q => { q.choices[0].correct = false; },
    (q, s) => { s.schemaVersion = 3; },
  ];
  for (const edit of cases) { const scene = structuredClone(valid()); edit(scene.questions[0], scene); assert.throws(() => check(scene)); }
});

test("fixed unapproved IC candidate satisfies this guard without claiming full publication readiness", async () => {
  const { readFile } = await import("node:fs/promises");
  const { createHash } = await import("node:crypto");
  const bytes = await readFile("tests/fixtures/ic-topup05-answer-proposal.json");
  assert.equal(createHash("sha256").update(bytes).digest("hex"), "445caeed20a4e0c8ce58f3ee0cae225df0b43a4e8e56e3d07a2e46df51796141");
  const scene = JSON.parse(bytes.toString("utf8"));
  scene.questions = scene.questions.filter((q: { id: string }) => q.id.endsWith("topup-05"));
  assert.equal(scene.questions.length, 1);
  check(scene);
});
