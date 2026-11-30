// 地區 — the country a user's 圖鑑, 場面 and 旅遊 belong to (parent repo
// ADR 0004). It is not the language being learned: two 地區 can share one, so
// code that decides by place reads a destination and code that decides by
// language reads `targetLanguageFor(direction)`.
//
// Code, not a table, like topic-presets.ts and travel/destinations.ts: the list
// changes only with a deploy. Served by /api/destinations so the apps can list
// a 地區 whose language they already support without a release.
//
// `learningDirection` is what the 地區 is learned in, as older apps and the
// language-scoped code (progress, saved words, AI) still spell it. Today each
// direction has exactly one 地區, so the catalogue modules below the routes
// still take a direction; a second 地區 in one language changes that.

import type { LearningDirection, UiLang } from "./settings";

export type DestinationId = "japan" | "australia";

interface Copy {
  "zh-Hant": string;
  "zh-Hans": string;
  ja: string;
  en: string;
}

export interface Destination {
  id: DestinationId;
  name: Copy;
  atlasTitle: Copy;
  atlasSubtitle: Copy;
  learningDirection: LearningDirection;
  /** Recorded voices a word may carry for this 地區, in the order a picker lists them. */
  voiceLocales: readonly string[];
  /** `UserSettings.accent` values offered here; empty when there is no choice. */
  accents: readonly ("us" | "uk" | "au")[];
  /** Ids from lib/topic-presets.ts, in display order. */
  topicPresetIds: readonly string[];
}

/** In the order a picker lists them; the first is a new account's. */
export const DESTINATIONS: readonly Destination[] = [
  {
    id: "australia",
    name: { "zh-Hant": "澳洲", "zh-Hans": "澳大利亚", ja: "オーストラリア", en: "Australia" },
    atlasTitle: { "zh-Hant": "澳洲圖鑑", "zh-Hans": "澳大利亚图鉴", ja: "オーストラリア図鑑", en: "Australia Atlas" },
    atlasSubtitle: {
      "zh-Hant": "為澳洲生活準備，先看圖學英文",
      "zh-Hans": "为澳大利亚生活做准备，先看图学英语",
      ja: "オーストラリアでの生活に向けて、絵で英語を学ぶ",
      en: "Get ready for life in Australia by learning English with pictures",
    },
    learningDirection: "zh-en",
    voiceLocales: ["en-US", "en-GB", "en-AU"],
    accents: ["us", "uk", "au"],
    // No travel set until there is Australian travel content (ADR 0004).
    topicPresetIds: ["student", "working-holiday"],
  },
  {
    id: "japan",
    name: { "zh-Hant": "日本", "zh-Hans": "日本", ja: "日本", en: "Japan" },
    atlasTitle: { "zh-Hant": "日本圖鑑", "zh-Hans": "日本图鉴", ja: "日本図鑑", en: "Japan Atlas" },
    atlasSubtitle: {
      "zh-Hant": "從日本日常看圖學日文",
      "zh-Hans": "从日本日常看图学日语",
      ja: "日本の日常を題材に、絵で日本語を学ぶ",
      en: "Learn Japanese with pictures from everyday life in Japan",
    },
    learningDirection: "zh-ja",
    voiceLocales: ["ja-JP"],
    accents: [],
    topicPresetIds: ["student", "working-holiday", "travel"],
  },
];

export const DEFAULT_DESTINATION: DestinationId = DESTINATIONS[0].id;

export function isDestinationId(raw: unknown): raw is DestinationId {
  return DESTINATIONS.some((d) => d.id === raw);
}

export function destination(id: DestinationId): Destination {
  const found = DESTINATIONS.find((d) => d.id === id);
  if (!found) throw new Error(`unknown destination ${id}`);
  return found;
}

export function learningDirectionFor(id: DestinationId): LearningDirection {
  return destination(id).learningDirection;
}

/** The 地區 a direction stands for when nothing more is known: the first one learned in it. */
export function defaultDestinationFor(direction: LearningDirection): DestinationId {
  const found = DESTINATIONS.find((d) => d.learningDirection === direction);
  if (!found) throw new Error(`no destination is learned in ${direction}`);
  return found.id;
}

/**
 * The 地區 a request's query states: `destination` when it names one, else
 * the one `learning` stands for (apps from before 地區 send only that).
 * Undefined when it states neither.
 */
export function destinationScopeOf(params: URLSearchParams): DestinationId | undefined {
  const named = params.get("destination");
  if (isDestinationId(named)) return named;
  const learning = params.get("learning");
  return learning === "zh-en" || learning === "zh-ja" ? defaultDestinationFor(learning) : undefined;
}

export interface LocalizedDestination {
  id: DestinationId;
  name: string;
  atlasTitle: string;
  atlasSubtitle: string;
  learningDirection: LearningDirection;
  targetLanguage: "en" | "ja";
  voiceLocales: string[];
  accents: string[];
}

export function localizeDestinations(lang: UiLang): LocalizedDestination[] {
  return DESTINATIONS.map((d) => ({
    id: d.id,
    name: d.name[lang],
    atlasTitle: d.atlasTitle[lang],
    atlasSubtitle: d.atlasSubtitle[lang],
    learningDirection: d.learningDirection,
    targetLanguage: d.learningDirection === "zh-ja" ? "ja" : "en",
    voiceLocales: [...d.voiceLocales],
    accents: [...d.accents],
  }));
}
