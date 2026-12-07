import assert from "node:assert/strict";
import test from "node:test";
import { routeOf, sceneById } from "../lib/scene-walk/content";
import { WALK_AGAIN_TEXT, type WalkSupport, type WalkTurnBody, type WalkUserBody } from "../lib/scene-walk/contracts";
import { answeredTag, pickRoute, walkLedger, walkRecap } from "../lib/scene-walk/progress";
import { walkTranscript } from "../lib/scene-walk/service";
import type { MessageRow } from "../lib/topic-chat/store";

const konbini = sceneById("konbini-checkout")!;
const bento = routeOf(konbini, "bento")!;
const q = (id: string) => `konbini-checkout.${id}`;
const t = (n: number) => new Date(2026, 11, n);

let seq = 0;
function row(kind: "ai" | "user", body: object): MessageRow {
  seq += 1;
  return { id: `m${seq}`, kind, topicId: "konbini-checkout", topicVersion: 1, requestId: `r${seq}`,
    body: body as Record<string, unknown>, createdAt: new Date(2026, 11, 1, 0, seq) };
}
function turn(questionId?: string, options: [string, boolean][] = []): WalkTurnBody {
  return { line: { text: "いらっしゃいませ" }, questionId, closing: false,
    options: options.map(([text]) => ({ label: text, answer: { text } })), optionFits: options.map(([, fits]) => fits) };
}
const ai = (questionId?: string) => row("ai", turn(questionId));
const you = (text: string, support: WalkSupport[] = [], answered?: WalkUserBody["answered"]) =>
  row("user", { text, support, answered } satisfies WalkUserBody);
const fit = (id: string) => ({ questionId: q(id), fits: true });
const miss = (id: string) => ({ questionId: q(id), fits: false });

test("route: first walk takes the first route", () => assert.equal(pickRoute(konbini, []).id, "bento"));
test("route: then one not walked yet", () =>
  assert.equal(pickRoute(konbini, [{ routeId: "bento", createdAt: t(1) }]).id, "alcohol"));
test("route: then the least recently walked", () => assert.equal(pickRoute(konbini, [
  { routeId: "bento", createdAt: t(1) }, { routeId: "alcohol", createdAt: t(2) }, { routeId: "bento", createdAt: t(3) },
]).id, "alcohol"));

test("tag: nothing when Moira's line asked no route question", () =>
  assert.equal(answeredTag(turn(undefined), "はい", [], "yes"), undefined));
test("tag: 請再說一次 is never a miss", () =>
  assert.equal(answeredTag(turn(q("heat")), WALK_AGAIN_TEXT, ["again"], "no"), undefined));
test("tag: a tapped option uses the option's own fits, not the model's", () => {
  const previous = turn(q("heat"), [["お願いします", true], ["袋いりません", false]]);
  assert.deepEqual(answeredTag(previous, "袋いりません", ["option"], "yes"), { questionId: q("heat"), fits: false });
});
test("tag: typed text uses the model's judgement; n/a leaves it untagged", () => {
  assert.deepEqual(answeredTag(turn(q("bag")), "いりません", [], "yes"), { questionId: q("bag"), fits: true });
  assert.deepEqual(answeredTag(turn(q("bag")), "いりません", [], "no"), { questionId: q("bag"), fits: false });
  assert.equal(answeredTag(turn(q("bag")), "えっと", [], "n/a"), undefined);
});

test("ledger: asked, misses and what is left in route order", () => {
  const l = walkLedger(bento, [ai(q("heat")), you("x", [], miss("heat")), ai(q("heat")), you("y", [], miss("heat"))]);
  assert.deepEqual([...l.asked], [q("heat")]);
  assert.equal(l.misses.get(q("heat")), 2);
  assert.deepEqual(l.remaining, [q("bag"), q("utensils"), q("point-card"), q("payment")]);
});

test("ledger: a miss is no longer counted once its 問句 got an answer that fits", () => {
  const l = walkLedger(bento, [
    ai(q("heat")), you("x", [], miss("heat")), ai(q("heat")), you("お願いします", [], fit("heat")),
    ai(q("bag")), you("y", [], miss("bag")),
  ]);
  assert.deepEqual([...l.misses], [[q("bag"), 1]]);
  assert.deepEqual([...l.asked], [q("heat"), q("bag")]);
  // The 回顧 still sees the miss: heat was not understood the first time.
  assert.equal(walkRecap(konbini, bento, [ai(q("heat")), you("x", [], miss("heat")), ai(q("heat")),
    you("お願いします", [], fit("heat"))]).listening[0].understood, false);
});

const heatOf = (messages: MessageRow[]) => walkRecap(konbini, bento, messages).listening.find(x => x.questionId === q("heat"))!;

test("recap: first answer fits with no subtitles, slow or example → understood", () =>
  assert.equal(heatOf([ai(q("heat")), you("お願いします", ["option"], fit("heat"))]).understood, true));
test("recap: 幫我表達 does not spoil understood", () =>
  assert.equal(heatOf([ai(q("heat")), you("お願いします", ["express"], fit("heat"))]).understood, true));
test("recap: 請再說一次 then a fit still counts", () =>
  assert.equal(heatOf([ai(q("heat")), you(WALK_AGAIN_TEXT, ["again"]), ai(q("heat")), you("お願いします", [], fit("heat"))]).understood, true));
test("recap: subtitles on the re-ask spoil it", () =>
  assert.equal(heatOf([ai(q("heat")), you(WALK_AGAIN_TEXT, ["again", "subtitles"]), ai(q("heat")),
    you("お願いします", [], fit("heat"))]).understood, false));
test("recap: slow or example on the answer spoil it", () => {
  assert.equal(heatOf([ai(q("heat")), you("お願いします", ["slow"], fit("heat"))]).understood, false);
  assert.equal(heatOf([ai(q("heat")), you("お願いします", ["example"], fit("heat"))]).understood, false);
});
test("recap: a miss then a fit is not understood", () =>
  assert.equal(heatOf([ai(q("heat")), you("x", [], miss("heat")), ai(q("heat")), you("お願いします", [], fit("heat"))]).understood, false));
test("recap: an asked question with no tagged answer is asked but not understood", () => {
  const r = heatOf([ai(q("heat")), you("えっと", [])]);
  assert.deepEqual(r, { questionId: q("heat"), asked: true, understood: false });
});
test("recap: screen questions are listed apart, with no understood", () => {
  const r = walkRecap(konbini, bento, [ai(q("payment"))]);
  assert.deepEqual(r.screen, [{ questionId: q("payment"), asked: true }]);
  assert.ok(!r.listening.some(x => x.questionId === q("payment")));
});
test("recap: questions never asked are asked: false; interludes are not listed", () => {
  const r = walkRecap(konbini, bento, [ai(undefined), ai(q("bag")), you("いりません", [], fit("bag"))]);
  assert.deepEqual(r.listening.map(x => x.questionId), [q("heat"), q("bag"), q("utensils"), q("point-card")]);
  assert.deepEqual(r.listening.map(x => x.asked), [false, true, false, false]);
  assert.deepEqual(r.listening.map(x => x.understood), [false, true, false, false]);
  assert.deepEqual(r.screen, [{ questionId: q("payment"), asked: false }]);
});
test("transcript: Moira sees the latest 24 lines, oldest first, with the 問句 each of hers asked", () => {
  const messages = [row("topic" as "ai", { x: 1 })];
  for (let i = 0; i < 15; i++) messages.push(ai(q("heat")), you(`a${i}`));
  const lines = walkTranscript(messages);
  assert.equal(lines.length, 24);
  assert.deepEqual(lines[0], { speaker: "moira", text: "いらっしゃいませ", questionId: q("heat") });
  assert.deepEqual(lines.at(-1), { speaker: "you", text: "a14" });
  assert.deepEqual(lines.at(-3), { speaker: "you", text: "a13" });
});

test("recap: topic rows are ignored", () => {
  const r = heatOf([row("topic" as "ai", { x: 1 }), ai(q("heat")), you("お願いします", [], fit("heat"))]);
  assert.equal(r.understood, true);
});
