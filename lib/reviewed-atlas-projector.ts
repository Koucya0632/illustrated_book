/**
 * Internal projection primitive. Nothing in this module loads a production
 * registry, authenticates a user, verifies bytes at a remote URL, or enables a
 * route. The caller MUST obtain base from an authorized, explicitly scoped
 * source and pass a server-controlled review registry, never request data.
 * Existing routes remain closed until those boundaries have been reviewed.
 */
import { createHash } from "node:crypto";
import { localizeSpans } from "./word-localize";
import { validateLearningSpanQuality } from "./example-span-corpus";
import { toZhHans } from "./opencc";
import type { LearningDirection, UiLang } from "./settings";
import type { Example, GlossSpanRow, Word } from "../types";

type Destination = "japan" | "australia";
type Target = "en" | "ja";
// Some reviewed regional copy has an independently authored simplified
// version. Preserve it when present; do not silently replace it with a
// character conversion of the traditional wording.
type Texts = { en: string; ja: string; "zh-Hant": string; "zh-Hans"?: string };
type ReviewedAsset = { url: string; fileSha256: string; reviewed: true };
type ReviewedAudio = ReviewedAsset & { sourceTextSha256: string };
type Audio = Record<string, ReviewedAudio>;
type Spans = { en: GlossSpanRow[]; ja: GlossSpanRow[] };
type MentionEvidence = {
  reviewed: true;
  sourceTextSha256: string;
  spansSha256: string;
  reviewSha256: string;
  wordIds: string[];
  ownerGroup?: { start: number; end: number; term: string; startOffset?: number; endOffset?: number };
  ownerHomograph?: { spanIndex: number; otherWordIds: string[] };
  contextualHomograph?: { spanIndex: number; wordId: string; otherWordIds: string[] };
};
type MentionCatalogue = Record<Target, Record<string, {
  terms: string[]; status: "published"; reviewDestinations: Destination[];
  /** Mainline exclusions do not remove search, saved or existing-review access. */
  mainlineExcluded?: Destination[];
}>>;

export type ReviewedAtlasCandidate = {
  id: string;
  destination: Destination;
  learning: LearningDirection;
  ui: UiLang;
  baseSha256: string;
  /** Evidence is reviewed outside this module and bound by the trusted digest. */
  contentReviewSha256: string;
  mentionCatalogueSha256: string;
  image: ReviewedAsset;
  headwordAudio: Audio;
  headwordGloss: Texts;
  explanation: Texts;
  definition: Texts & { spans: Spans };
  examples: Array<Texts & { sortOrder: number; cefrLevel: string; spans: Spans; audio: Audio;
    mentions: Record<Target, MentionEvidence> }>;
};

/** Produced by the trusted server authorization boundary, never parsed from a request. */
export type ServerAtlasAccessDecision = {
  subjectId: string;
  wordId: string;
  destination: Destination;
  learning: LearningDirection;
  allowed: true;
};

export type ProjectedAtlasExample = Example & { mentionedWordIds: string[] };
export type ProjectedAtlasWord = Omit<Word, "examples"> & { examples: ProjectedAtlasExample[] };

export type ReviewedAtlasRegistry = {
  enabled: boolean;
  /** SERVER-OWNED immutable content hashes, not approval claims from clients. */
  approvedCandidateSha256: ReadonlySet<string>;
  /** SERVER-OWNED, scope-authorized published terms from a fixed catalogue snapshot. */
  mentionCatalogue: MentionCatalogue;
  /** Trusted complete eligible main-catalogue pool for this account and scope. */
  reviewPool: { subjectId: string; destination: Destination; learning: LearningDirection;
    wordIds: string[]; sourceSnapshotSha256: string };
};

const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const isHash = (text: unknown): text is string => typeof text === "string" && /^[a-f0-9]{64}$/.test(text);
const text = (s: unknown): s is string => typeof s === "string" && !!s.trim();
function isAsset(value: ReviewedAsset | undefined): value is ReviewedAsset {
  if (!value || value.reviewed !== true || !isHash(value.fileSha256)) return false;
  try {
    const url = new URL(value.url);
    return url.protocol === "https:" && !!url.hostname && !url.username && !url.password;
  } catch { return false; }
}
function requireAudio(audio: Audio, locales: readonly string[], expected: string,
  seen: { urls: Map<string, string>; hashes: Map<string, string> }): Record<string, string> {
  if (!audio || typeof audio !== "object") throw new Error("reviewed audio unavailable");
  const urls: Record<string, string> = {};
  for (const locale of locales) {
    const item = audio[locale];
    const sourceHash = digest(expected);
    if (!isAsset(item) || item.sourceTextSha256 !== sourceHash ||
        (seen.urls.has(item.url) && seen.urls.get(item.url) !== sourceHash) ||
        (seen.hashes.has(item.fileSha256) && seen.hashes.get(item.fileSha256) !== sourceHash)) {
      throw new Error("reviewed audio unavailable");
    }
    seen.urls.set(item.url, sourceHash); seen.hashes.set(item.fileSha256, sourceHash);
    urls[locale] = item.url;
  }
  return urls;
}
function requireTexts(value: Texts): void {
  if (!value || !text(value.en) || !text(value.ja) || !text(value["zh-Hant"]) ||
      (Object.hasOwn(value, "zh-Hans") && !text(value["zh-Hans"]))) throw new Error("reviewed text unavailable");
}
const WORD_FIELDS = new Set([
  "id", "word", "alsoKnownAs", "category", "partOfSpeech", "pronunciation", "reading", "readingSegments",
  "targetLanguage", "audioUrl", "audioUrls", "imageUrl", "cefrLevel", "status", "definitions", "chinese",
  "englishDefinition", "targetDefinition", "targetDefinitionSpans", "chineseDefinition", "examples", "tags",
  "relations", "collocations", "collocationsZh", "note", "etymology", "forms", "relatedWords", "confusingWords",
]);
const EXAMPLE_FIELDS = new Set(["en", "target", "zh", "translations", "spans", "audioUrls", "cefrLevel", "sortOrder", "mentionedWordIds"]);
const kana = /^[\p{Script=Hiragana}\p{Script=Katakana}\u30fc\u3099\u309a]+$/u;
function normalizedKana(value: string): string {
  return [...value.normalize("NFKC")].map((character) => {
    const code = character.codePointAt(0)!;
    return code >= 0x30a1 && code <= 0x30f6 ? String.fromCodePoint(code - 0x60) : character;
  }).join("");
}
/** Check script and observable kana; human review still checks the actual reading. */
function plausibleJapaneseReading(source: string, reading: unknown): boolean {
  if (!text(reading) || !kana.test(reading.normalize("NFKC")) || !/[\u3041-\u3096\u30a1-\u30fa]/u.test(reading.normalize("NFKC"))) return false;
  const spoken = normalizedKana(reading);
  const observed = [...normalizedKana(source)].filter((character) => kana.test(character));
  let cursor = 0;
  for (const character of observed) {
    const index = spoken.indexOf(character, cursor);
    if (index < 0) return false;
    cursor = index + character.length;
  }
  return true;
}
function requireSpans(sentence: string, spans: GlossSpanRow[], japanese: boolean): void {
  if (!Array.isArray(spans) || spans.some((s) => !s || typeof s.text !== "string" || !s.glosses || typeof s.glosses !== "object") ||
      spans.map((s) => s.text).join("") !== sentence) throw new Error("reviewed spans unavailable");
  if (spans.some((s) => Object.hasOwn(s.glosses, "zh-Hans") && !text(s.glosses["zh-Hans"]))) {
    throw new Error("reviewed spans unavailable");
  }
  const taps = spans.filter((s) => Object.keys(s.glosses).length > 0);
  const authored = spans.map((s) => ({t:s.text, z:s.glosses["zh-Hant"], j:s.glosses.ja, e:s.glosses.en, r:s.reading}));
  if (validateLearningSpanQuality(japanese ? "ja" : "en", authored).length > 0 ||
      taps.length < 2 || taps.length > 8 || taps.some((s) =>
    !text(s.text) || s.text !== s.text.trim() || !/[\p{L}\p{N}]/u.test(s.text) ||
    !["zh-Hant", "en", "ja"].every((key) => text(s.glosses[key])) ||
    (japanese && !plausibleJapaneseReading(s.text, s.reading)))) {
    throw new Error("reviewed spans unavailable");
  }
}
function normalizedTerm(value: string): string {
  return value.normalize("NFKC").trim().toLocaleLowerCase("en");
}
/** Built afresh per call; only server-provided published, region-visible terms enter. */
function mentionIndex(catalogue: MentionCatalogue, language: Target, destination: Destination): Map<string, Set<string>> {
  const terms = catalogue?.[language];
  if (!terms || typeof terms !== "object" || Array.isArray(terms)) throw new Error("reviewed mentions unavailable");
  const index = new Map<string, Set<string>>();
  for (const [id, item] of Object.entries(terms)) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || item?.status !== "published" ||
        !Array.isArray(item.reviewDestinations) || item.reviewDestinations.length === 0 ||
        item.reviewDestinations.some((value) => value !== "japan" && value !== "australia") ||
        !Array.isArray(item.terms) || item.terms.length === 0 || item.terms.some((term) => !text(term))) {
      throw new Error("reviewed mentions unavailable");
    }
    if (!item.reviewDestinations.includes(destination)) continue;
    for (const term of item.terms) {
      const normalized = normalizedTerm(term);
      const matches = index.get(normalized) ?? new Set<string>();
      matches.add(id); index.set(normalized, matches);
    }
  }
  return index;
}
/** Rebuild queue exclusions from reviewed new-sentence spans, never old data. */
function requireMentions(
  entry: ReviewedAtlasCandidate["examples"][number], language: Target,
  index: Map<string, Set<string>>, wordId: string,
): string[] {
  const evidence = entry.mentions?.[language];
  const spans = entry.spans[language];
  if (!evidence || evidence.reviewed !== true || !isHash(evidence.reviewSha256) ||
      evidence.sourceTextSha256 !== digest(entry[language]) ||
      evidence.spansSha256 !== digest(JSON.stringify(spans)) || !Array.isArray(evidence.wordIds) ||
      evidence.wordIds.some((id) => typeof id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) ||
      new Set(evidence.wordIds).size !== evidence.wordIds.length || !evidence.wordIds.includes(wordId)) {
    throw new Error("reviewed mentions unavailable");
  }
  const found = new Set<string>();
  const homographs = new Map<number, { wordId: string; otherWordIds: string[] }>();
  if (evidence.ownerHomograph) homographs.set(evidence.ownerHomograph.spanIndex, {...evidence.ownerHomograph,wordId});
  if (evidence.contextualHomograph) {
    const {spanIndex,wordId:contextualWordId,otherWordIds}=evidence.contextualHomograph;
    if (contextualWordId===wordId || homographs.has(spanIndex))throw new Error("reviewed mentions unavailable");
    homographs.set(spanIndex,{wordId:contextualWordId,otherWordIds});
  }
  for (const [spanIndex, span] of spans.entries()) {
    if (span.wordId && Object.keys(span.glosses).length === 0) throw new Error("reviewed mentions unavailable");
    const literal = text(span.text) ? [...(index.get(normalizedTerm(span.text)) ?? [])] : [];
    const hasBase = span.baseForm !== undefined && span.baseForm !== null;
    if (hasBase && !text(span.baseForm)) throw new Error("reviewed mentions unavailable");
    const base = hasBase ? [...(index.get(normalizedTerm(span.baseForm!)) ?? [])] : literal;
    // A direct term hit cannot be hidden by an unrelated/missing base form.
    // Inflections such as buses→bus may use the base if the literal has no hit.
    const homograph = homographs.get(spanIndex);
    if (homograph) {
      const alternatives = literal.filter(id=>id!==homograph.wordId).sort();
      const recorded = homograph.otherWordIds;
      if (span.wordId!==homograph.wordId || !literal.includes(homograph.wordId) || !alternatives.length ||
          (hasBase && normalizedTerm(span.baseForm!)!==normalizedTerm(span.text)) ||
          !Array.isArray(recorded) || JSON.stringify([...recorded].sort())!==JSON.stringify(alternatives)) {
        throw new Error("reviewed mentions unavailable");
      }
      // The reviewed click stays with the intended appliance. Every identical
      // label is excluded from listening choices, including the other sense.
      for (const id of literal) found.add(id);
      homographs.delete(spanIndex);
      continue;
    }
    if (literal.length > 1 || base.length > 1 ||
        (hasBase && literal.length === 1 && (base.length !== 1 || literal[0] !== base[0]))) {
      throw new Error("reviewed mentions unavailable");
    }
    const matches = literal.length ? literal : base;
    if ((matches.length === 1 && span.wordId !== matches[0]) ||
        (span.wordId != null && (matches.length !== 1 || span.wordId !== matches[0]))) {
      throw new Error("reviewed mentions unavailable");
    }
    if (span.wordId) found.add(span.wordId);
  }
  if (homographs.size) throw new Error("reviewed mentions unavailable");
  const ownerGroup = evidence.ownerGroup;
  if (ownerGroup !== undefined) {
    if (!ownerGroup || !Number.isSafeInteger(ownerGroup.start) || !Number.isSafeInteger(ownerGroup.end) ||
        ownerGroup.start < 0 || ownerGroup.end >= spans.length || ownerGroup.start > ownerGroup.end ||
        !text(ownerGroup.term) || found.has(wordId)) {
      throw new Error("reviewed mentions unavailable");
    }
    const sourceSpans = spans.slice(ownerGroup.start, ownerGroup.end + 1);
    const source = sourceSpans.map(span => span.text).join("");
    const start = ownerGroup.startOffset === undefined ? 0 : ownerGroup.startOffset;
    const lastLength = sourceSpans[sourceSpans.length - 1].text.length;
    const endOffset = ownerGroup.endOffset === undefined ? lastLength : ownerGroup.endOffset;
    const end = source.length - lastLength + endOffset;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(endOffset) ||
        start < 0 || start >= sourceSpans[0].text.length || endOffset <= 0 || endOffset > lastLength ||
        start >= end || (sourceSpans.length === 1 && start === 0 && end === source.length)) {
      throw new Error("reviewed mentions unavailable");
    }
    // An inner phrase identifies an owner for the queue without replacing the
    // surrounding phrase's click target or changing the sentence/audio.
    const sentenceStart = spans.slice(0, ownerGroup.start).reduce((length, span) => length + span.text.length, 0);
    const sentence = entry[language];
    const wordCharacter = /[\p{L}\p{N}-]/u;
    if (language === "en" && (wordCharacter.test(sentence[sentenceStart + start - 1] ?? "") ||
                              wordCharacter.test(sentence[sentenceStart + end] ?? ""))) {
      throw new Error("reviewed mentions unavailable");
    }
    const phrase = source.slice(start, end);
    const term = normalizedTerm(ownerGroup.term);
    const matches = index.get(term);
    // Japanese possessive の may be a separate, non-clickable display span.
    const visibleTerm = normalizedTerm(phrase);
    const canonicalPhrase = language === "ja" && start === 0 && end === source.length &&
      ownerGroup.end === ownerGroup.start + 2 &&
      spans[ownerGroup.start + 1].text === "の" && !spans[ownerGroup.start + 1].wordId
      ? normalizedTerm(spans[ownerGroup.start].text + spans[ownerGroup.end].text)
      : visibleTerm;
    const visibleMatches = index.get(visibleTerm);
    if ((term !== visibleTerm && term !== canonicalPhrase) || matches?.size !== 1 || !matches.has(wordId) ||
        (visibleMatches && (visibleMatches.size !== 1 || !visibleMatches.has(wordId)))) {
      throw new Error("reviewed mentions unavailable");
    }
    found.add(wordId);
  }
  const rebuilt = [...found].sort();
  if (JSON.stringify(rebuilt) !== JSON.stringify([...evidence.wordIds].sort())) throw new Error("reviewed mentions unavailable");
  return rebuilt;
}
function localized(value: Texts, ui: UiLang): string {
  if (ui === "zh-Hans") return value["zh-Hans"] ?? toZhHans(value["zh-Hant"]);
  return value[ui];
}

/** Confined to the new reviewed projection; legacy localization is unchanged. */
function localizeReviewedSpans(spans: GlossSpanRow[], ui: UiLang) {
  const result = localizeSpans(spans, ui);
  if (ui !== "zh-Hans") return result;
  return result.map((span, index) => {
    const reviewed = spans[index].glosses["zh-Hans"];
    return reviewed === undefined ? span : { ...span, gloss: reviewed };
  });
}

/**
 * The exact candidate digest, scope and localized base digest must already be
 * authorized by the caller's immutable server-owned registry. This function
 * validates structural/text-asset binding only; digest strings are not proof
 * that bytes were fetched, rights cleared, or a person listened.
 */
export function projectReviewedAtlasWord(
  base: Word,
  scope: { destination: Destination; learning: LearningDirection; ui: UiLang },
  registry: ReviewedAtlasRegistry,
  candidate: ReviewedAtlasCandidate,
  access: ServerAtlasAccessDecision,
): ProjectedAtlasWord {
  const target: Target = scope.learning === "zh-ja" ? "ja" : "en";
  if (!access || access.allowed !== true || !text(access.subjectId) || access.wordId !== base.id ||
      access.destination !== scope.destination || access.learning !== scope.learning ||
      !registry || registry.enabled !== true || !(registry.approvedCandidateSha256 instanceof Set) ||
      !registry.reviewPool || registry.reviewPool.subjectId !== access.subjectId ||
      registry.reviewPool.destination !== scope.destination || registry.reviewPool.learning !== scope.learning ||
      !isHash(registry.reviewPool.sourceSnapshotSha256) || !Array.isArray(registry.reviewPool.wordIds) ||
      !registry.reviewPool.wordIds.includes(base.id) ||
      registry.reviewPool.wordIds.some((id) => typeof id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) ||
      new Set(registry.reviewPool.wordIds).size !== registry.reviewPool.wordIds.length ||
      !candidate || !isHash(candidate.contentReviewSha256) || !isHash(candidate.mentionCatalogueSha256) ||
      !registry.mentionCatalogue || candidate.mentionCatalogueSha256 !== digest(JSON.stringify(registry.mentionCatalogue)) ||
      !registry.approvedCandidateSha256.has(digest(JSON.stringify(candidate))) ||
      candidate.id !== base.id || candidate.destination !== scope.destination ||
      candidate.learning !== scope.learning || candidate.ui !== scope.ui ||
      candidate.baseSha256 !== digest(JSON.stringify(base)) || base.targetLanguage !== target ||
      !["japan", "australia"].includes(scope.destination) || !["zh-en", "zh-ja"].includes(scope.learning) ||
      !["zh-Hant", "zh-Hans", "en", "ja"].includes(scope.ui) || !text(base.word) || base.status !== "published" ||
      Object.keys(base).some((key) => !WORD_FIELDS.has(key))) {
    throw new Error("reviewed projection unavailable");
  }
  if (!isAsset(candidate.image)) throw new Error("reviewed image unavailable");
  requireTexts(candidate.headwordGloss); requireTexts(candidate.explanation); requireTexts(candidate.definition);
  requireSpans(candidate.definition.en, candidate.definition.spans?.en, false);
  requireSpans(candidate.definition.ja, candidate.definition.spans?.ja, true);
  const locales = target === "ja" ? ["ja-JP"] : scope.destination === "australia" ? ["en-US", "en-GB", "en-AU"] : ["en-US", "en-GB"];
  const seen = { urls: new Map<string, string>(), hashes: new Map<string, string>() };
  const wordAudio = requireAudio(candidate.headwordAudio, locales, base.word, seen);
  if (!Array.isArray(candidate.examples) || candidate.examples.length !== 2 || !Array.isArray(base.examples) ||
      base.examples.length !== 2 || new Set(base.examples.map((e) => e.sortOrder)).size !== 2 ||
      base.examples.some((e) => !e || Object.keys(e).some((key) => !EXAMPLE_FIELDS.has(key))) ||
      !base.examples.some((e) => e.sortOrder === 0) || !base.examples.some((e) => e.sortOrder === 1) ||
      candidate.examples[0]?.en === candidate.examples[1]?.en ||
      candidate.examples[0]?.ja === candidate.examples[1]?.ja) {
    throw new Error("reviewed examples unavailable");
  }
  const mentionIndices = {en: mentionIndex(registry.mentionCatalogue, "en", scope.destination),
    ja: mentionIndex(registry.mentionCatalogue, "ja", scope.destination)};
  // The trusted caller must provide the complete eligible review pool,
  // including previously saved/learned words removed from the mainline. A
  // missing term mapping is not permission to ignore a possible distractor.
  const scopeTerms = registry.mentionCatalogue[target];
  if (registry.reviewPool.wordIds.some((id) => {
    const item = scopeTerms[id];
    return !item || item.status !== "published" || !item.reviewDestinations.includes(scope.destination);
  })) throw new Error("reviewed mentions unavailable");
  const examples = [...candidate.examples].sort((a, b) => a.sortOrder - b.sortOrder).map((e, index) => {
    if (e.sortOrder !== index || !(index === 0 ? ["A1", "A2"] : ["B1", "B2"]).includes(e.cefrLevel)) {
      throw new Error("reviewed examples unavailable");
    }
    requireTexts(e); requireSpans(e.en, e.spans?.en, false); requireSpans(e.ja, e.spans?.ja, true);
    // Check both directions; the selected list is rebuilt from new target spans.
    const mentionedEnglish = requireMentions(e, "en", mentionIndices.en, base.id);
    const mentionedJapanese = requireMentions(e, "ja", mentionIndices.ja, base.id);
    const targetText = e[target];
    const selectedAudio = requireAudio(e.audio, locales, targetText, seen);
    const translated = localized(e, scope.ui);
    const zh = translated === targetText ? "" : translated;
    return { ...structuredClone(base.examples.find((old) => old.sortOrder === index)!),
      en: target === "ja" ? "" : e.en, target: targetText, zh,
      translations: { zh: e["zh-Hant"], ja: e.ja },
      spans: localizeReviewedSpans(e.spans[target], scope.ui), audioUrls: selectedAudio,
      mentionedWordIds: target === "ja" ? mentionedJapanese : mentionedEnglish,
      cefrLevel: e.cefrLevel as "A1" | "A2" | "B1" | "B2", sortOrder: index };
  });
  const targetDefinition = candidate.definition[target];
  const explanation = localized(candidate.explanation, scope.ui);
  const out = structuredClone(base);
  return { ...out, imageUrl: candidate.image.url, chinese: localized(candidate.headwordGloss, scope.ui),
    chineseDefinition: explanation === targetDefinition ? undefined : explanation,
    englishDefinition: target === "en" ? candidate.definition.en : undefined,
    targetDefinition, targetDefinitionSpans: localizeReviewedSpans(candidate.definition.spans[target], scope.ui),
    definitions: [{ language: scope.ui === "ja" ? "ja" : scope.ui === "en" ? "en" : "zh",
      definition: localized(candidate.definition, scope.ui), sortOrder: 0 }],
    audioUrl: target === "en" ? wordAudio["en-US"] : undefined, audioUrls: wordAudio, examples };
}
