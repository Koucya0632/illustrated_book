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
    } else {
      const response = question.response as { answer?: unknown; action?: unknown; text?: unknown; audio?: unknown; voice?: unknown } | null | undefined;
      if (response?.answer != null) {
        const answer = response.answer as Record<string, unknown>;
        const choices = (question as typeof question & { choices?: { id?: unknown; correct?: unknown; text?: Record<string, unknown> }[] }).choices;
        const correct = Array.isArray(choices) ? choices.filter(choice => choice?.correct === true) : [];
        const langs = ["zh-Hant", "zh-Hans", "en"] as const;
        const required = scene.destination === "japan" ? langs : langs.slice(0, 2);
        const nonblank = (value: unknown): value is string => typeof value === "string" && !!value.trim();
        const ids = Array.isArray(choices) ? choices.map(choice => choice?.id) : [];
        const validChoices = ids.length > 0 && ids.every(nonblank) && new Set(ids).size === ids.length &&
          choices!.every(choice => required.every(lang => nonblank(choice?.text?.[lang])) &&
            (choice?.text?.en == null || nonblank(choice.text.en)));
        const screens = question.phrasings as (typeof question.phrasings[number] & { screen?: {
          interaction?: unknown; heading?: unknown; detail?: unknown; buttons?: unknown; choiceOrder?: unknown;
        } | null })[];
        const validScreens = Array.isArray(screens) && screens.length > 0 && screens.every(({ screen }) => {
          if (!screen || screen.interaction !== "read-only" || !nonblank(screen.heading) ||
              (screen.detail != null && !nonblank(screen.detail)) || !Array.isArray(screen.buttons) || screen.buttons.length !== 0 ||
              !Array.isArray(screen.choiceOrder) || screen.choiceOrder.length !== ids.length) return false;
          return new Set(screen.choiceOrder).size === ids.length && screen.choiceOrder.every(id => ids.includes(id));
        });
        const step = scene.stage?.steps?.[question.id] as { machine?: unknown } | undefined;
        if (question.kind !== "screen" || q.wordReveal !== "afterResolution" || q.beforeQuestion == null ||
            !validChoices || !validScreens || step?.machine != null ||
            typeof answer !== "object" || Array.isArray(answer) ||
            required.some(lang => typeof answer[lang] !== "string" || !(answer[lang] as string).trim()) ||
            (answer.en != null && (typeof answer.en !== "string" || !answer.en.trim())) ||
            response.action != null || response.text != null || response.audio != null || response.voice != null ||
            correct.length !== 1 || langs.some(lang => (answer[lang] ?? null) !== (correct[0]?.text?.[lang] ?? null))) {
          throw new Error(`${question.id}: invalid protected response.answer`);
        }
      }
      if (q.wordReveal != null) {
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
}
