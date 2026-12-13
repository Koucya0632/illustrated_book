import type { TransactionSql } from "postgres";
import type { CardWord } from "../types";
import { readAtlasBaselineCards } from "./data";
import { explicitPolicyDigest } from "./explicit-atlas-policy";
import { buildScopedChoicePoolInTransaction } from "./scoped-study-choice-catalog";
import type { ScopedDueEntry, ScopedDueScope } from "./scoped-study-due";
import { canStudyCard } from "./study-membership";
import type { UiLang } from "./settings";
import { cueContainsAnswer } from "./scoped-cue-text";
import { candidateWord } from "./distractors";
import { localChoiceCandidate, prepareChoiceCandidates, type StudyChoiceCandidate } from "./study-choices";
import type { ScopedAnswerGrant } from "./scoped-answer-token";
import type { readScopedQueueReleaseInTransaction } from "./scoped-queue-release";
import { australianJapaneseTextPracticeCue } from "./australian-text-practice";

type Scope = ScopedDueScope & {ui: UiLang};
type PublishedRelease = Awaited<ReturnType<typeof readScopedQueueReleaseInTransaction>>;

export async function readScopedStudyBaseline(tx: TransactionSql, scope: Scope, release: PublishedRelease) {
  const catalogue = await readAtlasBaselineCards(tx,scope,release.reviewedIds);
  const eligible = catalogue.filter(({card}) => canStudyCard(release.access, {
    source:"public", category:card.category, wordId:card.id,
  }));
  if (!eligible.length) return [];
  const pool = await buildScopedChoicePoolInTransaction(tx,scope,eligible.map(({card}) => ({
    wordId:card.id, category:card.category, reviewedHeadword:card.word,
  })),release.access);
  const byId = new Map(pool.pool.map(item => [item.wordId,item]));
  return eligible.map(({card,cueSources}) => {
    const answer = candidateWord(byId.get(card.id)!);
    const answerTerms = [card.word,...(answer.exclusions ?? [])];
    const regionCue = scope.destination==="australia" && scope.learning==="zh-ja" && scope.ui==="ja"
      ? australianJapaneseTextPracticeCue(card.id) : undefined;
    const fallbackCue = [...cueSources,...(regionCue ? [regionCue] : [])]
      .find(cue => /[\p{L}\p{N}]/u.test(cue) && !cueContainsAnswer(cue,answerTerms));
    return {card,answer,fallbackCue};
  });
}

export function scopedStudyEntries(release: PublishedRelease, baseline: Awaited<ReturnType<typeof readScopedStudyBaseline>>): ScopedDueEntry[] {
  return [
    ...release.entries.map(({word,mainline}) => ({wordId:word.id,category:word.category,mainline})),
    ...baseline.filter(({card,fallbackCue}) => card.textPromptOnly ? !!fallbackCue : !!(card.imageUrl || fallbackCue))
      .map(({card}) => ({wordId:card.id,category:card.category,mainline:!card.mainlineExcluded})),
  ];
}

export function baselineAnswerDigest(card: CardWord) {
  return explicitPolicyDigest(card);
}

export function currentBaselineItem(
  item: Awaited<ReturnType<typeof readScopedStudyBaseline>>[number],
  pool: readonly ReturnType<typeof candidateWord>[],
): {prompt: string; choices: StudyChoiceCandidate[]; textPromptOnly: boolean} | null {
  const {card,answer,fallbackCue} = item;
  const textPromptOnly = card.textPromptOnly === true || !card.imageUrl;
  const prompt = textPromptOnly ? fallbackCue : card.chinese;
  if (!prompt?.trim()) return null;
  const target = {...answer,gloss:prompt};
  const choices = prepareChoiceCandidates(target,pool.map(word => localChoiceCandidate(target,word))).slice(0,3);
  return choices.length===3 ? {prompt,choices,textPromptOnly} : null;
}

/** The caller holds the account/entitlement and active release locks. The
 * baseline grant is invalid once a review takes ownership or the word changes. */
export async function baselineAnswerStillAvailable(
  tx: TransactionSql, scope: Scope, release: PublishedRelease, grant: ScopedAnswerGrant,
) {
  if (!grant.baselineWordSha256 || release.reviewedIds.includes(grant.wordId)) return false;
  const [published] = await tx`SELECT id,category FROM words WHERE id=${grant.wordId}
    AND status='published' AND deleted_at IS NULL FOR SHARE NOWAIT`;
  if (!published || !canStudyCard(release.access,{source:"public",category:published.category,wordId:grant.wordId})) return false;
  const [current] = await readAtlasBaselineCards(tx,scope,release.reviewedIds,[grant.wordId]);
  return !!current && baselineAnswerDigest(current.card)===grant.baselineWordSha256;
}
