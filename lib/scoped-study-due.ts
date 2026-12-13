import type { TransactionSql } from "postgres";
import { readMembershipAccessInTransaction } from "./atlas/entitlement";
import { canStudyCard } from "./study-membership";
import type { LearningDirection } from "./settings";

/** This is an internal catalogue input, not request data. The caller must
 * verify every entry and its mainline flag against the reviewed scoped
 * registry in the same transaction before exposing any rows. */
export type ScopedDueEntry = { wordId: string; category: string; mainline: boolean };
export type ScopedDueScope = { destination: "japan" | "australia"; learning: LearningDirection; revision: string };
type ScopedCardRow = {
  id: number|string; word_id: string; card_type: string; front: string; back: string;
  explanation: string|null; tags: string[]; deck_key: string;
};
type ScopedReviewRow = ScopedCardRow & {
  user_id: string; card_id: number|string; status: string; interval_days: number|string;
  next_review_at: Date; review_count: number; mistake_count: number;
  last_rating: string|null; last_reviewed_at: Date|null;
};

function cardIdForClient(value: unknown): number {
  // PostgreSQL bigint columns arrive as strings. Keep the existing numeric
  // card and grant contract, and never issue a rounded or invalid ID.
  const id=typeof value==="string"&&/^[1-9][0-9]*$/.test(value) ? Number(value) : value;
  if (typeof id!=="number" || !Number.isSafeInteger(id) || id<=0) throw Error("scoped card identifier unavailable");
  return id;
}

/** Fresh scoped SRS selection. No shared cache, legacy regional inference,
 * static catalogue fallback, or client-supplied access decision is used.
 * This returns selection rows only; a queue must still project reviewed words,
 * validate the complete option pool and cues, and handle snapshot freshness. */
export async function readScopedDueInTransaction(
  tx: TransactionSql,
  subject: string,
  scope: ScopedDueScope,
  entries: readonly ScopedDueEntry[],
  options: { mode: "new" | "review" | "both"; limit: number; newLimit: number; categories?: readonly string[]; wordIds?: readonly string[] },
) {
  if (!entries.length || entries.length > 10000 || new Set(entries.map(e => e.wordId)).size !== entries.length ||
      entries.some(e => !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(e.wordId) || !e.category || typeof e.mainline !== "boolean") ||
      !Number.isInteger(options.limit) || options.limit < 1 || options.limit > 100 ||
      !Number.isInteger(options.newLimit) || options.newLimit < 0 || options.newLimit > 100 ||
      !["new", "review", "both"].includes(options.mode)) throw new Error("scoped queue unavailable");
  const settings = await tx`SELECT revision::text AS revision FROM user_atlas_scope_settings
    WHERE user_id=${subject}::uuid AND destination=${scope.destination} AND learning_direction=${scope.learning}`;
  if (settings.length !== 1 || settings[0].revision !== scope.revision) throw new Error("scoped queue unavailable");
  const access = await readMembershipAccessInTransaction(tx, subject);
  const ids = entries.map(e => e.wordId);
  const published = await tx`SELECT id,category FROM words WHERE id=ANY(${ids}) AND status='published' AND deleted_at IS NULL`;
  const byId = new Map(published.map(row => [row.id, row.category]));
  // Reject stale catalogue data instead of silently broadening or shrinking a
  // review pool. Actual entitlement limits may legitimately filter that pool.
  if (published.length !== entries.length || entries.some(e => byId.get(e.wordId) !== e.category)) throw new Error("scoped queue unavailable");
  // As in the live legacy queue, themes restrict new study; an explicit
  // review session keeps all previously learned eligible words.
  const selectedCategories = options.mode === "review" ? [] : options.categories ?? [];
  const explicitWords = options.wordIds === undefined ? undefined : new Set(options.wordIds);
  const eligible = entries.filter(e => (explicitWords ? explicitWords.has(e.wordId) :
    (!selectedCategories.length || selectedCategories.includes(e.category))) &&
    canStudyCard(access, {source:"public", category:e.category, wordId:e.wordId}));
  const eligibleIds = eligible.map(e => e.wordId);
  const newIds = eligible.filter(e => explicitWords || e.mainline).map(e => e.wordId);
  if (!eligibleIds.length) return [];
  const deck = scope.learning === "zh-ja" ? "image-ja" : "image-en";
  const review = options.mode === "new" ? [] : await tx<ScopedReviewRow[]>`
    SELECT c.id,c.word_id,c.card_type,c.front,c.back,c.explanation,c.tags,c.deck_key,
      uc.user_id,uc.card_id,uc.status,uc.interval_days,uc.next_review_at,uc.review_count,
      uc.mistake_count,uc.last_rating,uc.last_reviewed_at
    FROM user_cards uc JOIN cards c ON c.id=uc.card_id
    WHERE uc.user_id=${subject}::uuid AND uc.next_review_at<=now()
      AND c.deck_key=${deck} AND c.word_id=ANY(${eligibleIds})
    ORDER BY uc.next_review_at,c.id LIMIT ${options.limit}`;
  const budget = options.mode === "new" ? options.limit : options.mode === "review" ? 0 : Math.min(options.newLimit, options.limit-review.length);
  const fresh = budget <= 0 || !newIds.length ? [] : await tx<ScopedCardRow[]>`
    SELECT c.id,c.word_id,c.card_type,c.front,c.back,c.explanation,c.tags,c.deck_key
    FROM cards c WHERE c.deck_key=${deck} AND c.word_id=ANY(${newIds})
      AND NOT EXISTS (SELECT 1 FROM user_cards uc WHERE uc.user_id=${subject}::uuid AND uc.card_id=c.id)
    ORDER BY c.id LIMIT ${budget}`;
  return [
    ...review.map(row => {
      const id=cardIdForClient(row.id);
      const card_id=cardIdForClient(row.card_id);
      if(id!==card_id)throw Error("scoped card state mismatch");
      return {row:{...row,id,card_id},isReview:true as const};
    }),
    ...fresh.map(row => ({row:{...row,id:cardIdForClient(row.id)},isReview:false as const})),
  ];
}
