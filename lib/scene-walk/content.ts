import scenesCopy from "../../data/scene-walk/scenes.json";
import type { UiLanguage } from "../topic-chat/contracts";

export type WalkPartner = "clerk" | "staff" | "customer" | "manager";
export interface LocalizedText {
  "zh-Hant": string;
  "zh-Hans": string;
  en?: string;
}
export interface WalkQuestion {
  id: string;
  kind: "listening" | "screen";
  goal: LocalizedText;
  /** 有文字的問法。 */
  lines: { speaker: string; text: string }[];
  /** stage.steps[id].replies；沒有就是 []。 */
  replies: { text: string; meaning: LocalizedText; fits: boolean }[];
}
export interface WalkRoute {
  id: string;
  title: LocalizedText;
  intent: LocalizedText;
  questions: string[];
}
export interface WalkScene {
  id: string;
  revision: number;
  access: "free" | "lifetime";
  title: LocalizedText;
  routes: WalkRoute[];
  questions: WalkQuestion[];
}

// 副本由 scripts/sync-scene-walk.mjs 從 iOS 的場面 JSON 產生，只含 released 的場面。
const scenes = new Map<string, WalkScene>(
  (scenesCopy.scenes as WalkScene[]).map((scene) => [scene.id, scene]),
);

export function sceneById(id: string): WalkScene | null {
  return scenes.get(id) ?? null;
}

export function routeOf(scene: WalkScene, routeId: string): WalkRoute | null {
  return scene.routes.find((route) => route.id === routeId) ?? null;
}

const PARTNERS: readonly string[] = ["clerk", "staff", "customer", "manager"];

/** 依問句順序，取第一個不是 screen、register 的問法的說話人；不認得的當 clerk。 */
export function partnerOf(scene: WalkScene): WalkPartner {
  for (const question of scene.questions) {
    for (const line of question.lines) {
      if (line.speaker === "screen" || line.speaker === "register") continue;
      return PARTNERS.includes(line.speaker) ? (line.speaker as WalkPartner) : "clerk";
    }
  }
  return "clerk";
}

export function localized(text: LocalizedText, ui: UiLanguage): string {
  if (ui === "zh-Hant") return text["zh-Hant"];
  if (ui === "zh-Hans") return text["zh-Hans"];
  return text.en ?? text["zh-Hant"];
}
