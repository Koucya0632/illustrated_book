// Plays one 走一遍 route against the real model, in memory (no database), so a
// person can read how it goes before SCENE_WALK_ENABLED is switched on.
//
//   npx tsx --env-file=.env.local scripts/try-scene-walk.ts <sceneId> <routeId>
//
// The answers cycle: one that fits, one that does not, another that does not,
// 「請再說一次」, a typed sentence — until the closing line or MAX_TURNS.

import Anthropic from "@anthropic-ai/sdk";
import { usagePoints } from "../lib/assistant/pricing";
import { routeOf, partnerOf, sceneById } from "../lib/scene-walk/content";
import { WALK_AGAIN_TEXT, type WalkSupport, type WalkTurnBody, type WalkUserBody } from "../lib/scene-walk/contracts";
import { createSceneWalkModel, type WalkTranscriptLine } from "../lib/scene-walk/model";
import { answeredTag, walkLedger, walkRecap } from "../lib/scene-walk/progress";
import { SCENE_WALK_PRICING } from "../lib/scene-walk/service";
import { ModelFailure } from "../lib/topic-chat/model";
import type { MessageRow } from "../lib/topic-chat/store";

const MAX_TURNS = 20;
const UI = "zh-Hant" as const;
/** A short sentence a person might type in the scene, by scene id. */
const TYPED: Record<string, string> = {
  "konbini-checkout": "袋はいりません",
  restaurant: "食券をください",
  "conveyor-sushi": "お茶をください",
};

const [sceneId, routeId] = process.argv.slice(2);
const maybeScene = sceneId ? sceneById(sceneId) : null;
const maybeRoute = maybeScene && routeId ? routeOf(maybeScene, routeId) : null;
if (!maybeScene || !maybeRoute) {
  console.error("usage: try-scene-walk.ts <sceneId> <routeId>");
  process.exit(1);
}
const scene = maybeScene, route = maybeRoute;
const partner = partnerOf(scene);
// createStructuredCaller turns every API error into "assistant_unavailable", so
// the real cause is logged here, where the call is made. Only status, error
// message and stop_reason are printed — never headers or the request.
const client = new Anthropic({ timeout: 30_000, maxRetries: 1 });
const create = client.messages.create.bind(client.messages) as (...args: unknown[]) => Promise<unknown>;
(client.messages as unknown as { create: typeof create }).create = async (...args) => {
  try {
    const response = await create(...args) as { stop_reason?: string };
    if (response.stop_reason !== "end_turn") console.log(`  .. stop_reason: ${response.stop_reason}`);
    return response;
  } catch (error) {
    if (error instanceof Anthropic.APIError) console.log(`  .. API error: status ${error.status ?? "?"}: ${error.message}`);
    throw error;
  }
};
const model = createSceneWalkModel(client);

const rows: MessageRow[] = [];
let seq = 0;
const push = (kind: "ai" | "user", body: object) =>
  rows.push({ id: String(++seq), kind, topicId: "try", topicVersion: 1, requestId: String(seq), body: body as Record<string, unknown>, createdAt: new Date() });
const transcript = (): WalkTranscriptLine[] => rows.map((m): WalkTranscriptLine => {
  if (m.kind === "ai") {
    const { line, questionId } = m.body as unknown as WalkTurnBody;
    return { speaker: "moira", text: line.text, ...(questionId ? { questionId } : {}) };
  }
  return { speaker: "you", text: (m.body as unknown as WalkUserBody).text };
});

async function main() {
const STEPS = ["對得上的回應", "對不上的回應", "再對不上一次", "請再說一次", "自己打一句"] as const;
let total = 0, wasted = 0;
console.log(`# ${scene.id} / ${route.id}  (partner: ${partner}, route: ${route.questions.join(", ")})\n`);

for (let turn = 1; turn <= MAX_TURNS; turn++) {
  const previous = rows.findLast(m => m.kind === "ai")?.body as unknown as WalkTurnBody | undefined;
  let task: Parameters<typeof model.turn>[0]["task"] = { kind: "opening" };
  let label = "(opening)";
  if (previous) {
    if (!previous.options.length) break;
    const step = STEPS[(turn - 2) % STEPS.length];
    label = step;
    const fitsAt = previous.optionFits.indexOf(true);
    const missAt = previous.optionFits.map((f, i) => (f ? -1 : i)).filter(i => i >= 0);
    let answer: string, support: WalkSupport[] = ["option"];
    if (step === "對得上的回應") answer = previous.options[fitsAt].answer.text;
    else if (step === "對不上的回應") answer = previous.options[missAt[0]].answer.text;
    else if (step === "再對不上一次") answer = previous.options[missAt[1] ?? missAt[0]].answer.text;
    else if (step === "請再說一次") { answer = WALK_AGAIN_TEXT; support = ["again"]; }
    else { answer = TYPED[scene.id] ?? "お願いします"; support = []; }
    task = { kind: "reply", answer, support };
  }

  let generated;
  for (let attempt = 1; attempt <= 2 && !generated; attempt++) {
    try {
      generated = await model.turn({
        uiLanguage: UI, scene, route, partner, transcript: transcript(), ledger: walkLedger(route, rows), task,
      });
    } catch (error) {
      let spent = "";
      if (error instanceof ModelFailure) {
        const { inputTokens, outputTokens } = error.usage;
        const lost = inputTokens + outputTokens > 0 ? usagePoints(error.usage, SCENE_WALK_PRICING) : 0;
        wasted += lost;
        spent = ` [tokens in ${inputTokens} / out ${outputTokens}, ${lost} 點]`;
      }
      console.log(`  !! model call failed (attempt ${attempt}): ${error instanceof Error ? error.message : String(error)}${spent}`);
    }
  }
  if (!generated) { console.log("  !! giving up on this walk"); break; }

  const { previousFits, ...line } = generated.value;
  const points = task.kind === "reply" ? usagePoints(generated.usage, SCENE_WALK_PRICING) : 0;
  total += points;
  if (task.kind === "reply") {
    const answered = answeredTag(previous, task.answer, task.support, previousFits);
    push("user", { text: task.answer, support: task.support, ...(answered ? { answered } : {}) } satisfies WalkUserBody);
  }
  push("ai", line);

  console.log(`## 第 ${turn} 回  [${label}]${task.kind === "reply" ? `\n你: ${task.answer}  (support: ${task.support.join(",") || "-"})` : ""}`);
  console.log(`Moira: ${line.line.text}\n  讀音: ${line.line.reading}\n  翻譯: ${line.line.translation}`);
  console.log(`  question_id: ${line.questionId ?? "(none)"}   previous_fits: ${previousFits}   closing: ${line.closing}   點數: ${points}`);
  line.options.forEach((o, i) => console.log(`  ${line.optionFits[i] ? "[對]" : "[錯]"} ${o.answer.text} / ${o.answer.reading} / ${o.answer.translation}`));
  console.log("");
  if (line.closing) break;
}

console.log("## 回顧");
console.log(JSON.stringify(walkRecap(scene, route, rows), null, 2));
console.log(`\n未問到: ${walkLedger(route, rows).remaining.join(", ") || "(none)"}`);
console.log(`總點數（成功的回合）: ${total}`);
console.log(`失敗呼叫用掉的點數: ${wasted}`);
console.log(`總計（含失敗呼叫）: ${total + wasted}`);
}

main().catch(error => { console.error(error); process.exit(1); });
