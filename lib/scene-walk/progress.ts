// 走一遍's progress, worked out from what the conversation already stores:
// which route to walk next, which 問句 have been asked or missed, and the 回顧.
// Nothing here calls the model.

import type { MessageRow } from "../topic-chat/store";
import type { WalkRoute, WalkScene } from "./content";
import type { WalkRecap, WalkSupport, WalkTurnBody, WalkUserBody } from "./contracts";

/** 第一趟走第一條路線，之後輪到還沒走過的，都走過就從最久沒走的開始。 */
export function pickRoute(scene: WalkScene, walked: { routeId: string; createdAt: Date }[]): WalkRoute {
  const lastWalked = new Map<string, number>();
  for (const { routeId, createdAt } of walked) {
    lastWalked.set(routeId, Math.max(lastWalked.get(routeId) ?? -Infinity, createdAt.getTime()));
  }
  const fresh = scene.routes.find(route => !lastWalked.has(route.id));
  if (fresh) return fresh;
  // Array.sort is stable, so a tie keeps route order.
  return [...scene.routes].sort((a, b) => lastWalked.get(a.id)! - lastWalked.get(b.id)!)[0];
}

export interface WalkLedger {
  asked: Set<string>;
  /** 還沒有對上的回答的問句，各沒對上幾次；對上之後就不算了。 */
  misses: Map<string, number>;
  /** 照路線順序 */
  remaining: string[];
}

const turnOf = (row: MessageRow) => row.body as unknown as WalkTurnBody;
const userOf = (row: MessageRow) => row.body as unknown as WalkUserBody;

export function walkLedger(route: WalkRoute, messages: MessageRow[]): WalkLedger {
  const inRoute = new Set(route.questions);
  const asked = new Set<string>();
  const misses = new Map<string, number>();
  const fitted = new Set<string>();
  for (const row of messages) {
    if (row.kind === "ai") {
      const id = turnOf(row).questionId;
      if (id && inRoute.has(id)) asked.add(id);
    } else if (row.kind === "user") {
      const answered = userOf(row).answered;
      if (!answered || !inRoute.has(answered.questionId)) continue;
      if (answered.fits) fitted.add(answered.questionId);
      else misses.set(answered.questionId, (misses.get(answered.questionId) ?? 0) + 1);
    }
  }
  for (const id of fitted) misses.delete(id);
  return { asked, misses, remaining: route.questions.filter(id => !asked.has(id)) };
}

/** 這一回有沒有對上 Moira 上一句問的問句；沒有問句、或是「請再說一次」，不標。 */
export function answeredTag(
  previous: WalkTurnBody | undefined,
  text: string,
  support: WalkSupport[],
  modelFits: "yes" | "no" | "n/a",
): WalkUserBody["answered"] {
  if (!previous?.questionId || support.includes("again")) return undefined;
  const typed = text.trim();
  const tapped = previous.options.findIndex(option => option.answer.text === typed);
  if (tapped >= 0 && tapped < previous.optionFits.length) {
    return { questionId: previous.questionId, fits: previous.optionFits[tapped] };
  }
  if (modelFits === "n/a") return undefined;
  return { questionId: previous.questionId, fits: modelFits === "yes" };
}

/** 一次就聽懂：第一次標記的回答就對上，而且這一題沒開字幕、沒用慢速、沒看示範回答。 */
const SPOILERS: WalkSupport[] = ["subtitles", "slow", "example"];

export function walkRecap(scene: WalkScene, route: WalkRoute, messages: MessageRow[]): WalkRecap {
  const { asked } = walkLedger(route, messages);
  const firstFit = new Map<string, boolean>();
  const supports = new Map<string, Set<WalkSupport>>();
  let previous: WalkTurnBody | undefined;
  for (const row of messages) {
    if (row.kind === "ai") {
      previous = turnOf(row);
    } else if (row.kind === "user") {
      const user = userOf(row);
      const id = previous?.questionId;
      if (id) {
        const used = supports.get(id) ?? new Set<WalkSupport>();
        user.support.forEach(kind => used.add(kind));
        supports.set(id, used);
      }
      if (user.answered && !firstFit.has(user.answered.questionId)) {
        firstFit.set(user.answered.questionId, user.answered.fits);
      }
    }
  }

  const recap: WalkRecap = { listening: [], screen: [] };
  for (const questionId of route.questions) {
    const question = scene.questions.find(q => q.id === questionId);
    if (!question) continue;
    const wasAsked = asked.has(questionId);
    if (question.kind === "screen") {
      recap.screen.push({ questionId, asked: wasAsked });
      continue;
    }
    const used = supports.get(questionId);
    const understood = wasAsked && firstFit.get(questionId) === true
      && !SPOILERS.some(kind => used?.has(kind));
    recap.listening.push({ questionId, asked: wasAsked, understood });
  }
  return recap;
}
