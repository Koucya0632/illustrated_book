import type { RawScene } from "./package";

const speakers = new Set([
  "clerk", "staff", "lifeguard", "customer", "manager", "supervisor", "guest", "tutor", "headTenant",
  "coworker", "stationStaff", "driver", "announcement", "teacher", "seniorColleague", "register", "screen",
]);

/** Minimum fields both mobile decoders need for schema 4, checked on publication.
 * This is not a full client-schema, content, word-reference or media audit.
 */
export function checkMobileContract(scene: RawScene): void {
  if (scene.schemaVersion !== 4) return;
  if (!Array.isArray(scene.questions)) throw new Error(`${scene.id}: schema 4 requires questions`);
  for (const question of scene.questions) {
    const wordIds = (question as typeof question & { wordIds?: unknown }).wordIds;
    if (!Array.isArray(wordIds) || wordIds.some(id => typeof id !== "string")) {
      throw new Error(`${question.id}: schema 4 requires wordIds as a list of strings`);
    }
    if (!Array.isArray(question.phrasings) || question.phrasings.length === 0) {
      throw new Error(`${question.id}: schema 4 requires phrasings with a first role`);
    }
    const roles = question.phrasings.map(phrasing =>
      (phrasing as (typeof phrasing & { role?: unknown }) | null)?.role);
    if (roles.some(role => role !== "first" && role !== "review") || !roles.includes("first")) {
      throw new Error(`${question.id}: schema 4 requires valid phrasing role values and a first role`);
    }
    for (const phrasing of question.phrasings) {
      const value = phrasing as typeof phrasing & { speed?: unknown; ambience?: unknown; voice?: unknown };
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
}
