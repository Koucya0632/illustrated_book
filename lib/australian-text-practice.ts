import ids from "@/data/australian-text-practice-ids.json";
import japaneseCues from "@/data/japanese-text-practice-cues.json";
import australianCues from "@/data/australian-regional-text-cues.json";
import type { LearningDirection } from "./settings";
import type { UiLang } from "./settings";
import { australianDefinition } from "./australian-definition-corrections";

const textPracticeIds = new Set<string>(ids);
const australianJapaneseHints: Record<string, string> = {
  "mold-remover": "湿気の多い場所に生える菌を落とすための洗浄剤。",
  "cooking-wine": "食材の臭みを抑え、風味を加えるために調理中に使うアルコール飲料。",
  "post-office": "手紙や小包を出したり、切手を買ったりできる場所。",
  "stop-sign": "交差点などで車にいったん完全に止まるよう求める道路標識。",
  "taxi-stand": "料金を払って乗る車が、客を待つために列を作る場所。",
};

export function australianJapaneseTextPracticeCue(id: string): string | undefined {
  return Object.hasOwn(australianJapaneseHints,id) ? australianJapaneseHints[id] : undefined;
}

/** These picture-dictionary details require text cues for a fair quiz. */
export function usesAustralianTextPractice(id: string, direction: LearningDirection): boolean {
  return direction === "zh-en" && textPracticeIds.has(id);
}

export function usesTextPractice(id: string, direction: LearningDirection): boolean {
  return usesAustralianTextPractice(id, direction) ||
    (direction === "zh-ja" && Object.hasOwn(japaneseCues, id));
}

export function hasDedicatedTextPracticeCue(id: string, direction: LearningDirection): boolean {
  return (direction === "zh-en" && Object.hasOwn(australianCues, id)) ||
    (direction === "zh-ja" && Object.hasOwn(japaneseCues, id));
}

export function textPracticeCue(id: string, direction: LearningDirection, lang: UiLang, existing: string): string {
  if (direction === "zh-ja" && Object.hasOwn(japaneseCues, id)) {
    return japaneseCues[id as keyof typeof japaneseCues][lang];
  }
  if (direction === "zh-en" && Object.hasOwn(australianCues, id)) {
    return australianCues[id as keyof typeof australianCues][lang];
  }
  return australianTextPracticeCue(id, direction, lang, existing);
}

// The shared English definitions for these entries explicitly describe Japan.
// Keep the practice cue regional without changing the source word or audio.
export function australianTextPracticeCue(
  id: string, direction: LearningDirection, lang: UiLang, existing: string,
): string {
  return usesAustralianTextPractice(id, direction) && (lang === "en" || lang === "ja")
    ? australianDefinition(id, direction, lang) ?? existing
    : existing;
}
