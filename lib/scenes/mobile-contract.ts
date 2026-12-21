import type { RawScene } from "./package";

const speakers = new Set([
  "clerk", "staff", "lifeguard", "customer", "manager", "supervisor", "guest", "tutor", "headTenant",
  "coworker", "stationStaff", "driver", "announcement", "teacher", "seniorColleague", "register", "screen",
]);

/** Some fields both mobile decoders need, checked on publication.
 * Schema 3 only checks wordIds; schema 4 checks additional fields.
 * This is not a full client-schema, content, word-reference or media audit.
 */
// Shape only: localization quality and whether a choice is correct require content review.
function localized(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const text = value as Record<string, unknown>;
  return typeof text["zh-Hant"] === "string" && typeof text["zh-Hans"] === "string" &&
    (text.en == null || typeof text.en === "string");
}

export function checkMobileContract(scene: RawScene): void {
  // Schema 3 is currently publishable and both clients require wordIds there too.
  // This checks shape, not whether the content's vocabulary dependencies are fulfilled.
  if (scene.schemaVersion === 3) {
    if (!Array.isArray(scene.questions)) throw new Error(`${scene.id}: schema 3 requires questions`);
    for (const question of scene.questions) {
      const wordIds = (question as (typeof question & { wordIds?: unknown }) | null)?.wordIds;
      if (!Array.isArray(wordIds) || wordIds.some(id => typeof id !== "string")) {
        throw new Error(`${question?.id ?? scene.id}: schema 3 requires wordIds as a list of strings`);
      }
    }
    return;
  }
  if (scene.schemaVersion !== 4) return;
  if (!Array.isArray(scene.questions)) throw new Error(`${scene.id}: schema 4 requires questions`);
  for (const question of scene.questions) {
    if (typeof question?.id !== "string") throw new Error(`${scene.id}: schema 4 requires question IDs`);
    const wordIds = (question as typeof question & { wordIds?: unknown }).wordIds;
    if (!Array.isArray(wordIds) || wordIds.some(id => typeof id !== "string")) {
      throw new Error(`${question.id}: schema 4 requires wordIds as a list of strings`);
    }
    const fields = question as typeof question & { explanation?: unknown; choices?: unknown };
    if ((question.kind !== "listening" && question.kind !== "screen") ||
        !localized(question.goal) || !localized(fields.explanation) || !Array.isArray(fields.choices) ||
        fields.choices.some(choice => !choice || typeof choice !== "object" ||
          typeof choice.id !== "string" || typeof choice.correct !== "boolean" || !localized(choice.text))) {
      throw new Error(`${question.id}: schema 4 requires mobile question kind, localized text and choices`);
    }
    if (!Array.isArray(question.phrasings) || question.phrasings.length === 0) {
      throw new Error(`${question.id}: schema 4 requires phrasings with a first role`);
    }
    const response = question.response as { text?: unknown; action?: unknown; answer?: unknown; audio?: unknown; voice?: unknown } | null | undefined;
    if (!response || typeof response !== "object" || Array.isArray(response)) {
      throw new Error(`${question.id}: schema 4 requires a mobile response`);
    }
    const nonblankLocalized = (value: unknown): boolean => {
      if (!localized(value)) return false;
      const text = value as Record<string, unknown>;
      return [text["zh-Hant"], text["zh-Hans"], ...(text.en == null ? [] : [text.en])]
        .every(part => typeof part === "string" && part.trim().length > 0) &&
        (scene.destination !== "japan" || (typeof text.en === "string" && text.en.trim().length > 0));
    };
    const { text, action, answer, audio, voice } = response;
    const silent = audio == null && voice == null;
    const voiced = typeof audio === "string" && typeof voice === "string";
    if ((!silent && !voiced) ||
        (action != null && (!nonblankLocalized(action) || answer != null || text != null || !silent)) ||
        (answer != null && (!nonblankLocalized(answer) || action != null || text != null || !silent)) ||
        (action == null && answer == null && (typeof text !== "string" || !text.trim()))) {
      throw new Error(`${question.id}: invalid schema 4 mobile response`);
    }
    const roles = question.phrasings.map(phrasing =>
      (phrasing as (typeof phrasing & { role?: unknown }) | null)?.role);
    if (roles.some(role => role !== "first" && role !== "review") || !roles.includes("first")) {
      throw new Error(`${question.id}: schema 4 requires valid phrasing role values and a first role`);
    }
    for (const phrasing of question.phrasings) {
      const value = phrasing as typeof phrasing & { id?: unknown; speed?: unknown; ambience?: unknown; voice?: unknown };
      if (typeof value.id !== "string") throw new Error(`${question.id}: schema 4 requires phrasing IDs`);
      if (!speakers.has(value.speaker) || (value.speed !== "normal" && value.speed !== "fast") ||
          typeof value.ambience !== "boolean") {
        throw new Error(`${question.id}: schema 4 requires a supported speaker, speed and boolean ambience`);
      }
      const spoken = [value.text, value.voice, value.audio];
      if (!spoken.every(part => part == null) && !spoken.every(part => typeof part === "string")) {
        throw new Error(`${question.id}: phrasing text, voice and audio must be all present or all absent`);
      }
    }
  }
  const audience = (scene as RawScene & { audience?: { primary?: unknown; also?: unknown } | null }).audience;
  const audiences = new Set(["student", "working-holiday", "travel"]);
  if (!audience || typeof audience !== "object" || typeof audience.primary !== "string" || !audiences.has(audience.primary) ||
      (audience.also !== undefined && (!Array.isArray(audience.also) ||
        audience.also.some(value => typeof value !== "string" || !audiences.has(value))))) {
    throw new Error(`${scene.id}: schema 4 requires a supported audience`);
  }
}
