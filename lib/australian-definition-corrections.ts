import type { Word } from "@/types";
import type { LearningDirection, UiLang } from "./settings";
import { toZhHans } from "./opencc";

type Correction = { en: string; zh: string; ja: string };
const corrections: Record<string, Correction> = {
  "international-driving-permit": {
    en: "A document issued under an international convention for driving abroad, subject to the destination's rules.",
    zh: "依國際公約核發、供境外駕車使用的許可文件；是否適用須依目的地規定確認。",
    ja: "国際条約に基づき国外で運転するための許可書。使用できる条件は渡航先によって異なる。",
  },
  "express-mail": {
    en: "A postal service for faster delivery of mail.",
    zh: "以較快方式投遞信件或郵件的郵政服務。",
    ja: "手紙などの郵便物を通常より速く届ける郵便サービス。",
  },
  "stop-sign": {
    en: "A red octagonal road sign instructing drivers to stop.",
    zh: "指示駕駛人停車的紅色八角形道路標誌。",
    ja: "運転者に一時停止を指示する赤い八角形の道路標識。",
  },
};

export function australianDefinition(id: string, direction: LearningDirection, lang: UiLang): string | undefined {
  const correction = direction === "zh-en" ? corrections[id] : undefined;
  if (!correction) return undefined;
  if (lang === "en") return correction.en;
  if (lang === "ja") return correction.ja;
  return lang === "zh-Hans" ? toZhHans(correction.zh) : correction.zh;
}

/** Localized projection only: examples, audio, IDs and the Japan source remain untouched. */
export function applyAustralianDefinition(word: Word, direction: LearningDirection, lang: UiLang, imageReady: boolean): Word {
  if (!imageReady) return word;
  const description = australianDefinition(word.id, direction, lang);
  const english = australianDefinition(word.id, direction, "en");
  if (!description || !english) return word;
  return {
    ...word,
    englishDefinition: english,
    chinese: lang === "en" ? english : word.chinese,
    chineseDefinition: lang === "en" ? undefined : description,
    definitions: (lang === "en" || lang === "ja")
      ? word.definitions.map((definition, index) => index === 0 ? { ...definition, definition: description } : definition)
      : word.definitions,
  };
}
