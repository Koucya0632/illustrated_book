// Version-sensitive app fields must not depend on an arbitrary source checkout's validator.
import type { RawScene } from "./package";

const legacySpeakers = new Set(["clerk", "staff", "register", "screen"]);

export function checkWordReveal(scene: RawScene): void {
  // Unknown formats remain previewable drafts. They are never publishable by this guard.
  if (scene.schemaVersion !== 3 && scene.schemaVersion !== 4) return;
  for (const question of scene.questions) {
    const q = question as typeof question & { wordReveal?: unknown; beforeQuestion?: unknown; safetyAfterAttempt?: unknown };
    if (scene.schemaVersion === 3) {
      for (const field of ["wordReveal", "beforeQuestion", "safetyAfterAttempt"] as const) {
        if (q[field] != null) throw new Error(`${question.id}: ${field} requires schema 4`);
      }
      if ((question.response as { answer?: unknown } | null | undefined)?.answer != null) {
        throw new Error(`${question.id}: response.answer requires schema 4`);
      }
      if ((question.response as { action?: unknown } | null | undefined)?.action != null) {
        throw new Error(`${question.id}: response.action requires schema 4`);
      }
      for (const phrasing of question.phrasings) {
        if (phrasing.speaker != null && !legacySpeakers.has(phrasing.speaker)) throw new Error(`${question.id}: speaker requires schema 4`);
        const screen = (phrasing as typeof phrasing & { screen?: { interaction?: unknown; choiceOrder?: unknown } | null }).screen;
        if (screen?.interaction != null || screen?.choiceOrder != null) throw new Error(`${question.id}: screen interaction requires schema 4`);
      }
    } else if (q.wordReveal != null) {
      if (q.wordReveal !== "afterResolution") throw new Error(`${question.id}: invalid wordReveal`);
      if (question.kind === "screen") {
        const before = q.beforeQuestion as Record<string, unknown> | null | undefined;
        const languages = scene.destination === "japan" ? ["zh-Hant", "zh-Hans", "en"] : ["zh-Hant", "zh-Hans"];
        if (!before || languages.some(lang => typeof before[lang] !== "string" || !(before[lang] as string).trim())) {
          throw new Error(`${question.id}: protected screen requires beforeQuestion`);
        }
      }
    }
  }
}
