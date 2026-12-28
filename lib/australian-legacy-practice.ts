import type { CardWord } from "@/types";
import type { LearningDirection, UiLang } from "./settings";
import { usesTextPractice } from "./australian-text-practice";
import { excludedFromAustralianMainline } from "./australian-mainline";

// The opt-in is in the URL so public caches cannot mix client generations.
export function supportsTextPractice(requestUrl: string): boolean {
  return new URL(requestUrl).searchParams.get("textPractice") === "1";
}

export function legacyTextCueUrl(requestUrl: string, id: string, direction: LearningDirection, lang: UiLang): string | undefined {
  if (!usesTextPractice(id, direction) || supportsTextPractice(requestUrl)) return undefined;
  const version = direction === "zh-ja" ? "p0-japan-v1" : "p0-v1";
  return new URL(`/practice-cues/${version}/${lang}/${id}.png`, requestUrl).toString();
}

/** Old apps keep the searchable record, but no longer place it on a category shelf. */
export function legacyCardWord(word: CardWord, requestUrl: string, direction: LearningDirection, lang: UiLang): CardWord {
  if (supportsTextPractice(requestUrl)) return word;
  // Catalogue browsing can request the real picture independently of the
  // older client's text-only study queue and its answer-safe cue image.
  const imageUrl = new URL(requestUrl).searchParams.get("catalogueImages") === "1"
    ? undefined : legacyTextCueUrl(requestUrl, word.id, direction, lang);
  const hideFromShelf = excludedFromAustralianMainline(word.id, direction);
  return imageUrl || hideFromShelf
    ? { ...word, ...(imageUrl ? { imageUrl } : {}), ...(hideFromShelf ? { category: "" } : {}) }
    : word;
}
