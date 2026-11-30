// Per-user app settings. Server + client safe (no hooks, no Node imports).

import { DEFAULT_DESTINATION, defaultDestinationFor, isDestinationId, learningDirectionFor, type DestinationId } from "./destinations";

// Interface language for app chrome (iOS + web). `ja`/`en` are real interface
// languages (iOS ships full translations); they do NOT change study content,
// which stays Chinese-glossed — zh-Hans gets an OpenCC conversion, everything
// else reads the zh-Hant base. Orthogonal to `learningDirection` (the language
// being studied).
export type UiLang = "zh-Hant" | "zh-Hans" | "ja" | "en";
export type FontSize = "sm" | "md" | "lg";
export type LearningDirection = "zh-en" | "zh-ja";

export interface UserSettings {
  dailyGoal: number;
  accent: "us" | "uk" | "au";
  showZh: boolean;
  // Study themes: any of these category ids (words.category). Empty array
  // means "no theme picked" — home + study gate the daily-task UI behind
  // at least one selection.
  studyCategories: string[];
  // Card decks to study; empty array = all decks.
  studyDecks: string[];
  // The language being learned is independent from the app UI language.
  // A user may keep a Chinese UI while learning either English or Japanese.
  learningDirection: LearningDirection;
  // The 地區 (lib/destinations.ts). Always one learned in `learningDirection`.
  destination: DestinationId;
  uiLang: UiLang;
  fontSize: FontSize;
}

export const DEFAULT_SETTINGS: UserSettings = {
  dailyGoal: 12,
  accent: "us",
  showZh: true,
  studyCategories: [],
  studyDecks: [],
  learningDirection: learningDirectionFor(DEFAULT_DESTINATION),
  destination: DEFAULT_DESTINATION,
  uiLang: "zh-Hant",
  fontSize: "md",
};

// Card decks (deck_key) the user can pick to study. Only one deck exists
// today ("look at image, choose English"); the picker UI is hidden in the
// settings page, but the list stays so `normalizeStudyDecks` keeps an
// anchor for validation if the persisted value drifts.
export const STUDY_DECK_OPTIONS: { value: string; labelKey: string }[] = [
  { value: "image-en", labelKey: "set.deckImageEn" },
  { value: "image-ja", labelKey: "set.deckImageJa" },
];
export const STUDY_DECK_KEYS = STUDY_DECK_OPTIONS.map((o) => o.value);

// Keep only known deck keys, deduped, order following STUDY_DECK_KEYS.
function normalizeStudyDecks(raw: unknown): string[] {
  const arr = Array.isArray(raw) ? raw.map(String) : [];
  const set = new Set(arr);
  return STUDY_DECK_KEYS.filter((k) => set.has(k));
}

export const DAILY_GOAL_MIN = 1;
export const DAILY_GOAL_MAX = 100;

export const ACCENT_OPTIONS: { value: UserSettings["accent"]; label: string }[] = [
  { value: "us", label: "美式英語" },
  { value: "uk", label: "英式英語" },
  { value: "au", label: "澳式英語" },
];

export function accentToLang(accent: UserSettings["accent"]): string {
  if (accent === "au") return "en-AU";
  return accent === "uk" ? "en-GB" : "en-US";
}

// Clamp a free-form daily goal to an integer in [MIN, MAX]; fall back to the
// default when not a finite number.
export function clampDailyGoal(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_SETTINGS.dailyGoal;
  return Math.min(DAILY_GOAL_MAX, Math.max(DAILY_GOAL_MIN, Math.round(n)));
}

// Validate, dedupe, and keep the input order of category ids
// (lowercase + hyphen, e.g. "living-room"). Anything not matching the
// id shape is dropped silently rather than coerced.
function normalizeStudyCategories(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== "string") continue;
    if (!/^[a-z][a-z-]{0,30}$/.test(v)) continue;
    if (seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

const UI_LANGS: UiLang[] = ["zh-Hant", "zh-Hans", "ja", "en"];

/** Clamp an arbitrary code to a supported UI language (unknown → zh-Hant). */
export function normalizeUiLang(raw: unknown): UiLang {
  return UI_LANGS.includes(raw as UiLang) ? (raw as UiLang) : "zh-Hant";
}
const FONT_SIZES: FontSize[] = ["sm", "md", "lg"];
const LEARNING_DIRECTIONS: LearningDirection[] = ["zh-en", "zh-ja"];

export function targetLanguageFor(direction: LearningDirection): "en" | "ja" {
  return direction === "zh-ja" ? "ja" : "en";
}

export function studyDeckFor(direction: LearningDirection): "image-en" | "image-ja" {
  return direction === "zh-ja" ? "image-ja" : "image-en";
}

/**
 * The direction and 地區, kept in agreement. A stated direction decides the
 * language: apps from before 地區 existed send only that, and a 地區 they echo
 * back from an earlier read may be stale. The 地區 is kept when it is learned
 * in that direction, else the direction's first 地區 stands in. With no
 * direction, a stated 地區 decides both.
 */
export function placeAndLanguage(
  rawDirection: unknown,
  rawDestination: unknown,
): { learningDirection: LearningDirection; destination: DestinationId } {
  const stated = LEARNING_DIRECTIONS.includes(rawDirection as LearningDirection)
    ? (rawDirection as LearningDirection)
    : undefined;
  const destination = isDestinationId(rawDestination) ? rawDestination : undefined;
  if (!stated) {
    return destination
      ? { learningDirection: learningDirectionFor(destination), destination }
      : { learningDirection: DEFAULT_SETTINGS.learningDirection, destination: DEFAULT_SETTINGS.destination };
  }
  return {
    learningDirection: stated,
    destination: destination && learningDirectionFor(destination) === stated ? destination : defaultDestinationFor(stated),
  };
}

/**
 * A settings write, as POST /api/users/settings receives it. Apps from before
 * 地區 send no `destination`: the stored one stays when it is still learned in
 * the direction they send, so an old app saving its daily goal does not move
 * a learner to another 地區 of the same language.
 */
export function settingsFromWrite(body: unknown, stored: UserSettings): UserSettings {
  const raw = (typeof body === "object" && body !== null && !Array.isArray(body) ? body : {}) as Partial<UserSettings>;
  return normalizeSettings("destination" in raw ? raw : { ...raw, destination: stored.destination });
}

// Coerce arbitrary input into a valid, complete settings object.
export function normalizeSettings(raw: Partial<UserSettings> | null | undefined): UserSettings {
  return {
    ...placeAndLanguage(raw?.learningDirection, raw?.destination),
    dailyGoal: clampDailyGoal(Number(raw?.dailyGoal)),
    accent: raw?.accent === "uk" || raw?.accent === "au" ? raw.accent : "us",
    showZh: typeof raw?.showZh === "boolean" ? raw.showZh : DEFAULT_SETTINGS.showZh,
    studyCategories: normalizeStudyCategories(raw?.studyCategories),
    studyDecks: normalizeStudyDecks(raw?.studyDecks),
    uiLang: normalizeUiLang(raw?.uiLang),
    fontSize: FONT_SIZES.includes(raw?.fontSize as FontSize) ? (raw!.fontSize as FontSize) : "md",
  };
}
