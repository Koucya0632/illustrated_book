// Shared by the server and browser. Native ports use the same data and contract
// fixtures (scripts/sync-study-choice-data.mjs).
import data from "./study-choice-data.json";

export type ChoiceLanguage = "en" | "ja";
export interface ChoiceWord {
  wordId: string;
  label: string;
  language: ChoiceLanguage;
  gloss: string;
  category?: string;
  pos?: string;
  /** Labels that cannot be offered beside this word, including authored synonyms. */
  exclusions?: string[];
}
export interface StudyChoiceCandidate extends ChoiceWord {
  tier: number;
  weight: number;
}

// The server compares one answer against the whole catalogue per card, so the
// same labels are normalised thousands of times per queue. Results are pure
// functions of the string; the returned Sets are shared and must not be mutated.
function memo<T>(fn: (text: string) => T): (text: string) => T {
  const cache = new Map<string, T>();
  return (text) => {
    let value = cache.get(text);
    if (value === undefined) {
      if (cache.size >= 50_000) cache.clear();
      value = fn(text);
      cache.set(text, value);
    }
    return value;
  };
}

export const choiceKey = memo((label: string): string =>
  // Pd includes hyphens, but NOT the Japanese prolonged sound mark (ー).
  label.normalize("NFKC").toLowerCase().replace(/[\s\p{Pd}]/gu, ""));

/** Every character choiceKey drops, so that SQL can ask the same question
 * (lib/atlas-db.ts). A name made only of these conflicts with every word. */
export const CHOICE_KEY_DROPPED =
  "\t\n\v\f\r -\u00a0\u058a\u05be\u1400\u1680\u1806" +
  "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a" +
  "\u2010\u2011\u2012\u2013\u2014\u2015\u2028\u2029\u202f\u205f" +
  "\u2e17\u2e1a\u2e3a\u2e3b\u2e40\u2e5d\u3000\u301c\u3030\u30a0" +
  "\ufe31\ufe32\ufe58\ufe63\ufeff\uff0d\u{10d6e}\u{10ead}";

const glosses = memo((gloss: string): ReadonlySet<string> =>
  new Set(gloss.normalize("NFKC").toLowerCase().split(/[/、,，;；]/u).map(s => s.trim()).filter(Boolean)));
const tokens = memo((label: string): ReadonlySet<string> =>
  new Set(label.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)));
const aliasGroups = new Map<string, Set<number>>();
data.aliases.forEach((group, i) => {
  for (const key of group.map(choiceKey)) {
    const groups = aliasGroups.get(key) ?? new Set<number>();
    groups.add(i);
    aliasGroups.set(key, groups);
  }
});
function sameAliasGroup(a: string, b: string): boolean {
  const ag = aliasGroups.get(a), bg = aliasGroups.get(b);
  if (!ag || !bg) return false;
  for (const i of ag) if (bg.has(i)) return true;
  return false;
}

/** Symmetric: also checked between the three distractors, not just the answer. */
export function choicesConflict(a: ChoiceWord, b: ChoiceWord): boolean {
  const ak = choiceKey(a.label), bk = choiceKey(b.label);
  if (!ak || !bk || ak === bk) return true;
  if (a.wordId === b.wordId && a.wordId !== "") return true;
  if (sameAliasGroup(ak, bk)) return true;
  if (a.exclusions?.some(x => choiceKey(x) === bk) || b.exclusions?.some(x => choiceKey(x) === ak)) return true;
  const at = tokens(a.label), bt = tokens(b.label);
  if (at.size && bt.size && ([...at].every(x => bt.has(x)) || [...bt].every(x => at.has(x)))) return true;
  if (/[\u3040-\u30ff\u4e00-\u9fff]/u.test(ak + bk) && (ak.includes(bk) || bk.includes(ak))) return true;
  const ag = glosses(a.gloss), bg = glosses(b.gloss);
  return [...ag].some(x => bg.has(x));
}

export const choiceReserve = data.reserve as ChoiceWord[];

/** The label written the way the answer is. A card made from a photo keeps the
 * name it was recognised or typed with ("Kettle"), while the catalogue is
 * lowercase, so the answer could be picked by its capital letter alone. The
 * distractors follow the answer, never the reverse: "Tokyo" must stay "Tokyo". */
export function matchLetterCase(answer: string, label: string): string {
  const letters = answer.replace(/[^\p{L}]/gu, "");
  if (!/^\p{Lu}/u.test(letters)) return label;
  if (letters.length > 1 && letters === letters.toUpperCase()) return label.toUpperCase();
  const words = answer.trim().split(/\s+/u);
  const everyWord = words.length > 1 && words.every(w => !/^\p{Ll}/u.test(w));
  return label.replace(everyWord ? /(^|\s)\p{Ll}/gu : /^\p{Ll}/u, start => start.toUpperCase());
}

/** A small portable RNG; the same seed gives the same result on all clients. */
export function choiceRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}
export function choiceHash(text: string): number {
  let hash = 2166136261;
  for (const b of new TextEncoder().encode(text)) hash = Math.imul(hash ^ b, 16777619) >>> 0;
  return hash;
}
export function freshChoiceSeed(): number {
  return Math.floor(Math.random() * 4294967296);
}

/** The fallback ranking deliberately knows less than the server's full scorer. */
export function localChoiceCandidate(target: ChoiceWord, word: ChoiceWord): StudyChoiceCandidate {
  const sameCategory = !!target.category && target.category === word.category;
  const samePos = !!target.pos && target.pos === word.pos;
  return { ...word, tier: sameCategory ? 2 : 3, weight: samePos ? 5 : 1 };
}

function candidateOrder(a: StudyChoiceCandidate, b: StudyChoiceCandidate): number {
  return a.tier - b.tier || b.weight - a.weight ||
    (choiceKey(a.label) < choiceKey(b.label) ? -1 : choiceKey(a.label) > choiceKey(b.label) ? 1 : 0);
}

/** At most 12 mutually compatible choices per tier; retain all tiers for retries. */
export function prepareChoiceCandidates(
  target: ChoiceWord, input: StudyChoiceCandidate[],
): StudyChoiceCandidate[] {
  const result: StudyChoiceCandidate[] = [];
  const counts = new Map<number, number>();
  // A reserve copy must never erase a stricter live synonym/gloss exclusion.
  const merged = new Map<string, StudyChoiceCandidate>();
  for (const c of input) {
    const key = `${c.language}:${choiceKey(c.label)}`;
    const old = merged.get(key);
    if (!old) { merged.set(key, { ...c }); continue; }
    const preferred = candidateOrder(old, c) <= 0 ? old : c;
    merged.set(key, { ...preferred, gloss: [old.gloss, c.gloss].filter(Boolean).join(" / "),
      exclusions: [...new Set([...(old.exclusions ?? []), ...(c.exclusions ?? [])])] });
  }
  for (const c of [...merged.values()].sort(candidateOrder)) {
    if (c.language !== target.language || !Number.isFinite(c.weight) || c.weight <= 0 ||
        !Number.isInteger(c.tier) || c.tier < 1 || c.tier > 4 ||
        (counts.get(c.tier) ?? 0) >= 12 || choicesConflict(target, c) ||
        result.some(other => choicesConflict(other, c))) continue;
    result.push(c);
    counts.set(c.tier, (counts.get(c.tier) ?? 0) + 1);
  }
  return result;
}

/** No three words can stand fairly beside this answer. */
export class InsufficientChoicesError extends Error {
  constructor(target: ChoiceWord) {
    super(`Insufficient fair study choices: ${target.wordId} (${target.language})`);
  }
}

export function assembleStudyChoices(
  target: ChoiceWord,
  candidates: StudyChoiceCandidate[],
  seed: number,
  previous: string[] = [],
  allowReserve = true,
): string[] {
  // Reserves are checked AFTER the target and incoming candidates, every time.
  const pool = prepareChoiceCandidates(target, [
    ...candidates,
    ...(allowReserve ? choiceReserve.map(w => ({ ...w, tier: 4, weight: 1 })) : []),
  ]);
  const random = choiceRandom(seed);
  const picked: StudyChoiceCandidate[] = [];
  const old = new Set(previous.filter(x => choiceKey(x) !== choiceKey(target.label)).map(choiceKey));
  function draw(limit: number, freshOnly: boolean) {
    for (const tier of [1, 2, 3, 4]) {
      const available = pool.filter(c => c.tier === tier && !picked.includes(c) && (!freshOnly || !old.has(choiceKey(c.label))));
      while (picked.length < limit && available.length) {
        let ticket = random() * available.reduce((sum, c) => sum + c.weight, 0);
        let i = 0;
        for (; i < available.length - 1; i++) {
          ticket -= available[i].weight;
          if (ticket < 0) break;
        }
        picked.push(available.splice(i, 1)[0]);
      }
    }
  }
  if (old.size) draw(2, true);
  draw(3, false);
  if (picked.length !== 3) throw new InsufficientChoicesError(target);
  const result = [target.label, ...picked.map(c => c.label)];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

/** A presentation snapshot survives redraws, catalogue refreshes and answer taps. */
export class StudyChoiceSession {
  private readonly snapshots = new Map<string, string[]>();
  private readonly previous = new Map<string, string[]>();
  constructor(private readonly seed = freshChoiceSeed()) {}

  choices(target: ChoiceWord, candidates: StudyChoiceCandidate[], variant = 0, allowReserve = true): string[] {
    const wordKey = `${target.language}:${target.wordId}`;
    const key = allowReserve ? `${wordKey}:${variant}` : `${wordKey}:${variant}:reviewed`;
    const cached = this.snapshots.get(key);
    if (cached) return cached;
    // Preserve legacy's seed/key so adding this guard doesn't alter old flows.
    const choices = assembleStudyChoices(target, candidates, (this.seed + choiceHash(key)) >>> 0, this.previous.get(wordKey), allowReserve);
    this.snapshots.set(key, choices);
    this.previous.set(wordKey, choices);
    return choices;
  }
}

/** Preflight for server-reviewed pools. Missing/malformed candidate data must
 * not be supplemented with local vocabulary or the bundled reserve. */
export function hasReviewedChoicePool(target: ChoiceWord, candidates: unknown): candidates is StudyChoiceCandidate[] {
  if (!Array.isArray(candidates) || candidates.some(c => !c || typeof c !== "object" ||
      typeof c.wordId !== "string" || typeof c.label !== "string" || typeof c.gloss !== "string" ||
      (c.language !== "en" && c.language !== "ja") || typeof c.tier !== "number" || typeof c.weight !== "number" ||
      (c.exclusions !== undefined && (!Array.isArray(c.exclusions) || c.exclusions.some((x:unknown)=>typeof x!=="string"))))) return false;
  return prepareChoiceCandidates(target,candidates).length >= 3;
}

/** Called before queue state is published. Legacy queues without a scope
 * revision retain their previous behavior. */
export function validReviewedQueueResponse(value: unknown, expectedScoped = false): boolean {
  if (!value || typeof value !== "object") return false;
  const data=value as {queue?:unknown;scopeRevision?:unknown};
  if(!Array.isArray(data.queue))return false;
  const scoped=Object.hasOwn(data,"scopeRevision");
  if(expectedScoped && !scoped)return false;
  if(scoped && (typeof data.scopeRevision!=="string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(data.scopeRevision)))return false;
  return data.queue.every(item=>{
    if(!item || typeof item!=="object")return !scoped;
    if(scoped && item.reviewedChoicesOnly!==true)return false;
    if(item.reviewedChoicesOnly!==true)return true;
    const w=item.word;
    if(!w || typeof w.id!=="string" || typeof w.word!=="string" || typeof w.chinese!=="string" ||
       (w.target_language!=="en" && w.target_language!=="ja") ||
       (item.choiceExclusions!==undefined && (!Array.isArray(item.choiceExclusions) || item.choiceExclusions.some((x:unknown)=>typeof x!=="string"))))return false;
    return hasReviewedChoicePool({wordId:w.id,label:w.word,language:w.target_language,gloss:w.chinese,category:w.category,exclusions:item.choiceExclusions},item.choiceCandidates);
  });
}
