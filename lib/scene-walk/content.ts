import scenesCopy from "../../data/scene-walk/scenes.json";
import type { RawScene } from "../scenes/package";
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
  /** 地區；走一遍只開日本的。 */
  destination: string;
  access: "free" | "lifetime";
  title: LocalizedText;
  routes: WalkRoute[];
  questions: WalkQuestion[];
}

// App 內建的 22 個場面，第 1 版。只在資料庫還沒有任何發佈紀錄時用（./scene-source）。
const scenes = new Map<string, WalkScene>(
  (scenesCopy.scenes as Omit<WalkScene, "destination">[]).map((scene) => [scene.id, { ...scene, destination: "japan" }]),
);

function text(value: LocalizedText): LocalizedText {
  return { "zh-Hant": value["zh-Hant"], "zh-Hans": value["zh-Hans"], ...(value.en ? { en: value.en } : {}) };
}

/** App 的場面 JSON 裡，走一遍要用的部分。 */
export function walkSceneOf(raw: RawScene): WalkScene {
  const steps = raw.stage?.steps ?? {};
  const routes = raw.stage?.routes?.length
    ? raw.stage.routes.map((r) => ({ id: r.id, title: text(r.title), intent: text(r.intent), questions: r.questions }))
    : [{ id: "all", title: text(raw.title), intent: text(raw.summary), questions: raw.questions.map((q) => q.id) }];
  return {
    id: raw.id,
    revision: raw.revision,
    destination: raw.destination,
    access: raw.access,
    title: text(raw.title),
    routes,
    questions: raw.questions.map((q) => ({
      id: q.id,
      kind: q.kind as WalkQuestion["kind"],
      goal: text(q.goal),
      lines: q.phrasings.flatMap((p) => (p.text == null ? [] : [{ speaker: p.speaker, text: p.text }])),
      replies: (steps[q.id]?.replies ?? []).map((r) => ({ text: r.text, meaning: text(r.meaning), fits: r.fits })),
    })),
  };
}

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
