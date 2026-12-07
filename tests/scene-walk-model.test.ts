import assert from "node:assert/strict";
import test from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { routeOf, sceneById } from "../lib/scene-walk/content";
import { WALK_AGAIN_TEXT } from "../lib/scene-walk/contracts";
import {
  AGAIN_NOTE, createSceneWalkModel, MOVE_ON_NOTE, SCREEN_NOTE, shapeWalkTurn, walkPrompt, WALK_RULES,
  type WalkTurnRequest,
} from "../lib/scene-walk/model";
import type { WalkLedger } from "../lib/scene-walk/progress";

const konbini = sceneById("konbini-checkout")!;
const bento = routeOf(konbini, "bento")!;
const q = (id: string) => `konbini-checkout.${id}`;

function ledgerWith(misses: Record<string, number> = {}, asked: string[] = Object.keys(misses)): WalkLedger {
  return {
    asked: new Set(asked),
    misses: new Map(Object.entries(misses)),
    remaining: bento.questions.filter(id => !asked.includes(id)),
  };
}
const allAsked = ledgerWith({}, bento.questions);

const bentoRequest: WalkTurnRequest = {
  uiLanguage: "zh-Hant", scene: konbini, route: bento, partner: "clerk",
  transcript: [], ledger: ledgerWith(), task: { kind: "opening" },
};
const replyTo = (answer: string) => ({ kind: "reply" as const, answer, support: [] });

type Raw = Parameters<typeof shapeWalkTurn>[1];
const opt = (answer: string, fits: boolean) =>
  ({ label: answer, answer, answer_reading: "", answer_translation: `回應${answer}`, fits });
function raw(over: Partial<Raw> = {}): Raw {
  return {
    previous_fits: "no", question_id: q("heat"), closing: false,
    line: "いらっしゃいませ。こちら、温めますか？", line_reading: "いらっしゃいませ。こちら、あたためますか？",
    line_translation: "歡迎光臨。這個要加熱嗎？",
    options: [opt("お願いします", true), opt("袋はいりません", false), opt("カードで払います", false)],
    example: "お願いします。", example_reading: "おねがいします。", example_translation: "麻煩你了。",
    ...over,
  };
}

test("shape: a question id outside the route becomes an interlude", () => {
  const turn = shapeWalkTurn(bentoRequest, raw({ question_id: "konbini-checkout.age-check" }), () => 0)!;
  assert.equal(turn.questionId, undefined);
  assert.equal(shapeWalkTurn(bentoRequest, raw({ question_id: "" }), () => 0)!.questionId, undefined);
  assert.equal(shapeWalkTurn(bentoRequest, raw(), () => 0)!.questionId, q("heat"));
});

test("shape: refuses a turn with no fitting option", () =>
  assert.equal(shapeWalkTurn(bentoRequest, raw({ options: [opt("a", false), opt("b", false)] })), null));

test("shape: refuses a turn where every option fits", () =>
  assert.equal(shapeWalkTurn(bentoRequest, raw({ options: [opt("a", true), opt("b", true), opt("c", true)] }), () => 0), null));

test("shape: refuses a turn left with one option that does not fit once duplicates are dropped", () =>
  assert.equal(shapeWalkTurn(bentoRequest, raw({ options: [opt("a", true), opt("b", false), opt("b", false)] }), () => 0), null));

test("shape: refuses a turn with no line", () =>
  assert.equal(shapeWalkTurn(bentoRequest, raw({ line: "  " }), () => 0), null));

test("shape: keeps one fitting and two others, shuffled by the given random", () => {
  const turn = shapeWalkTurn(bentoRequest, raw({ options: [opt("a", true), opt("b", true), opt("c", false), opt("d", false)] }), () => 0)!;
  assert.equal(turn.options.length, 3);
  assert.equal(turn.optionFits.filter(Boolean).length, 1);
  // Fisher–Yates with random 0 takes [a, c, d] to [c, d, a]: each option keeps its own fits.
  assert.deepEqual(turn.options.map(o => o.answer.text), ["c", "d", "a"]);
  assert.deepEqual(turn.optionFits, [false, false, true]);
});

test("shape: an answer given twice counts once, before the picking", () => {
  const turn = shapeWalkTurn(bentoRequest,
    raw({ options: [opt("a", false), opt("a", true), opt("b", true), opt("c", false), opt("d", false)] }), () => 0.99)!;
  // "a" was first given as not fitting, so its second, fitting copy is dropped and "b" is the fitting one.
  assert.deepEqual(turn.options.map(o => o.answer.text), ["b", "a", "c"]);
  assert.deepEqual(turn.optionFits, [true, false, false]);
});

test("shape: closing is ignored while a route question is unasked", () => {
  const turn = shapeWalkTurn({ ...bentoRequest, task: replyTo("はい") }, raw({ question_id: "", closing: true }), () => 0)!;
  assert.equal(turn.closing, false);
});

test("shape: closing is ignored on a turn that asks a question", () => {
  const turn = shapeWalkTurn({ ...bentoRequest, ledger: allAsked, task: replyTo("はい") },
    raw({ question_id: q("payment"), closing: true }), () => 0)!;
  assert.equal(turn.closing, false);
});

test("shape: closing holds once every route question was asked before", () => {
  const turn = shapeWalkTurn({ ...bentoRequest, ledger: allAsked, task: replyTo("カードで") },
    raw({ question_id: "", closing: true, line: "ありがとうございました。", line_reading: "ありがとうございました。", options: [] }), () => 0)!;
  assert.equal(turn.closing, true);
  assert.deepEqual(turn.options, []);
  assert.deepEqual(turn.optionFits, []);
});

test("shape: a closing turn drops the responses and example the model still sent", () => {
  const turn = shapeWalkTurn({ ...bentoRequest, ledger: allAsked, task: replyTo("カードで") },
    raw({ question_id: "", closing: true, line: "ありがとうございました。", line_reading: "ありがとうございました。" }), () => 0)!;
  assert.equal(turn.closing, true);
  assert.deepEqual(turn.options, []);
  assert.deepEqual(turn.optionFits, []);
  assert.equal(turn.example, undefined);
});

test("shape: an opening has previousFits n/a", () => {
  assert.equal(shapeWalkTurn(bentoRequest, raw({ previous_fits: "no" }), () => 0)!.previousFits, "n/a");
  assert.equal(shapeWalkTurn({ ...bentoRequest, task: replyTo("x") }, raw({ previous_fits: "no" }), () => 0)!.previousFits, "no");
});

test("prompt: lists the questions still to ask", () => {
  assert.ok(walkPrompt(bentoRequest).includes("konbini-checkout.bag"));
  const notAsked = (ledger: WalkLedger) => walkPrompt({ ...bentoRequest, ledger }).split("\n").find(l => l.startsWith("Not asked yet"));
  assert.equal(notAsked(ledgerWith({}, [q("heat"), q("bag")])),
    "Not asked yet, in route order: konbini-checkout.utensils, konbini-checkout.point-card, konbini-checkout.payment");
  assert.match(notAsked(allAsked)!, /^Not asked yet: none\./);
});

test("prompt: the scene, both parts, the person's goal and a sample marked for reference only", () => {
  const p = walkPrompt(bentoRequest);
  assert.match(p, /Convenience store checkout/);
  assert.match(p, /You play: the clerk/);
  assert.match(p, /want it heated/);
  assert.match(p, /温めますか？/);
  assert.match(p, /only for reference/);
  assert.match(p, /Interface language: Traditional Chinese/);
});

test("prompt: after one miss, tells Moira to settle it and move on", () => {
  const p = walkPrompt({ ...bentoRequest, ledger: ledgerWith({ "konbini-checkout.heat": 1 }), task: { kind: "reply", answer: "x", support: [] } });
  assert.ok(p.includes(MOVE_ON_NOTE) && p.includes("konbini-checkout.heat"));
  assert.ok(!walkPrompt({ ...bentoRequest, task: replyTo("x") }).includes(MOVE_ON_NOTE));
});

test("prompt: 請再說一次 asks the same question in new words", () => {
  assert.ok(walkPrompt({ ...bentoRequest, task: { kind: "reply", answer: WALK_AGAIN_TEXT, support: ["again"] } }).includes(AGAIN_NOTE));
  assert.ok(!walkPrompt({ ...bentoRequest, task: replyTo("はい") }).includes(AGAIN_NOTE));
});

test("prompt: a route with a screen question carries the screen note", () => {
  assert.ok(walkPrompt(bentoRequest).includes(SCREEN_NOTE));
  const cafe = sceneById("cafe")!;
  assert.ok(!walkPrompt({ ...bentoRequest, scene: cafe, route: cafe.routes[0] }).includes(SCREEN_NOTE));
});

test("prompt: Moira's lines carry the question they asked; the answer is sent apart", () => {
  const p = walkPrompt({
    ...bentoRequest, task: replyTo("袋はいりません"),
    transcript: [{ speaker: "moira", text: "こちら温めますか？", questionId: q("heat") }],
  });
  assert.match(p, /Moira \[konbini-checkout\.heat\]: こちら温めますか？/);
  assert.match(p, /<person_message>\n袋はいりません\n<\/person_message>/);
});

function fakeClient(reply: object, seen: { system?: string; prompt?: string }[]) {
  return { messages: { create: async (params: { system: { text: string }[]; messages: { content: string }[] }) => {
    seen.push({ system: params.system.map(block => block.text).join(""), prompt: params.messages[0].content });
    return { stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 10 },
      content: [{ type: "text", text: JSON.stringify(reply) }] };
  } } } as unknown as Anthropic;
}

test("model: a turn is asked with the walk rules and shaped with the given random", async () => {
  const seen: { system?: string; prompt?: string }[] = [];
  const generated = await createSceneWalkModel(fakeClient(raw(), seen), () => 0).turn(bentoRequest);
  assert.ok(seen[0].system!.startsWith(WALK_RULES));
  assert.equal(seen[0].prompt, walkPrompt(bentoRequest));
  assert.deepEqual(generated.value.optionFits, [false, false, true]);
  assert.equal(generated.usage.inputTokens, 100);
});

test("model: 幫我表達 says the idea as the person's reply", async () => {
  const seen: { system?: string; prompt?: string }[] = [];
  const model = createSceneWalkModel(fakeClient({ text: "温めてください。", reading: "あたためてください。", translation: "請幫我加熱。" }, seen));
  const generated = await model.express({
    uiLanguage: "zh-Hant", scene: konbini, partner: "clerk", idea: "要加熱",
    transcript: [{ speaker: "moira", text: "こちら温めますか？", questionId: q("heat") }],
  });
  assert.equal(generated.value.text, "温めてください。");
  assert.equal(generated.value.translation, "請幫我加熱。");
  assert.ok(seen[0].system!.startsWith(WALK_RULES));
  assert.match(seen[0].prompt!, /<what_the_person_wants_to_say>\n要加熱\n/);
});
