import { australianRentalGate } from "./catalogue/australian-rental-gate";
import { australianMainlineExcludedIds } from "./australian-mainline";
import "server-only";
import { unstable_cache } from "next/cache";
import { hiddenAustralianIds, australianVariantsCacheKey, regionalCatalogueActive } from "./australian-word-variants";
import { getSql } from "./db";
import { CATALOGUE_REVALIDATE_SECONDS } from "./catalogue-cache";
import { buildChoiceCandidates, candidateWord, type TargetMeta } from "./distractors";
import { readChoiceCatalog } from "./study-choice-catalog";
import { assembleStudyChoices, choicesConflict, choiceReserve, freshChoiceSeed, InsufficientChoicesError, matchLetterCase, prepareChoiceCandidates, type ChoiceLanguage, type StudyChoiceCandidate } from "./study-choices";
import type { Rating, Status } from "./srs";
import type { FuriganaSegment } from "./kana";
import { hintDefinition } from "./study-hint";

export interface CardRow {
  id: number | string;
  word_id: string;
  card_type: string;
  front: string;
  back: string;
  explanation: string | null;
  tags: string[];
  deck_key: string;
}

export interface UserCardRow {
  user_id: string;  // UUID
  card_id: number | string;
  status: Status;
  interval_days: number;
  next_review_at: string;
  review_count: number;
  mistake_count: number;
  last_rating: Rating | null;
  last_reviewed_at: string | null;
}

export interface DueCard {
  card: CardRow;
  state: UserCardRow | null; // null = brand new for this user
  word: {
    id: string;
    word: string;
    chinese: string;
    image_url: string;
    text_prompt_only?: boolean;
    pronunciation: string;
    reading?: string;
    readingSegments?: FuriganaSegment[];
    target_language: "en" | "ja";
    category: string;
    /// The 釋義 — the explanatory sentence the detail page prints under the
    /// headline, in the reader's own language. 複習's 求救提示 prints this
    /// instead of the gloss: 附提把、開口朝上的圓柱形容器 is a hint, 水桶 is the
    /// answer translated. Absent when the catalogue has none, and when it would
    /// only repeat `chinese` — see lib/study-hint.ts for why those are the same
    /// rule rather than two.
    definition?: string;
  };
  choices?: string[]; // Four options, including the answer; legacy clients keep using this.
  choiceCandidates?: StudyChoiceCandidate[];
  choiceExclusions?: string[];
  // Spelling MCQ options for the new-learn Step 3 ("pick the correct
  // spelling"). Shuffled, contains the correct back plus 3 algorithmic
  // misspellings from lib/misspellings. Same attach trigger as `choices`.
  spellingChoices?: string[];
  mastery?: number;  // current (decayed) mastery for this word, 0-100
}

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Pull all mastery rows for this user once, apply forgetting-curve decay,
// attach current mastery to each due card, then sort weakest-first within the
// already-due slice. New (unseen) cards stay at the end so review work isn't
// drowned out by fresh material.
//
// `prefetched` lets the caller (e.g. /api/study/queue) parallelize the mastery
// fetch with the queue fetch — when provided, this function skips the DB hit.
export async function attachMasteryAndSort(
  userId: string,
  due: DueCard[],
  prefetched?: { word_id: string; mastery: number; last_reviewed_at: string | null; review_count: number }[],
): Promise<DueCard[]> {
  if (due.length === 0) return due;
  const { applyDecay } = await import("./mastery");
  let rows = prefetched;
  if (!rows) {
    const { getAllMastery } = await import("./users-db");
    rows = await getAllMastery(userId);
  }
  const byWord = new Map<string, { mastery: number; lastReviewedAt: Date | null }>();
  for (const r of rows) {
    byWord.set(r.word_id, {
      mastery: r.mastery,
      lastReviewedAt: r.last_reviewed_at ? new Date(r.last_reviewed_at) : null,
    });
  }
  const now = new Date();
  for (const d of due) {
    const m = byWord.get(d.word.id);
    d.mastery = m ? Math.round(applyDecay(m.mastery, m.lastReviewedAt, now)) : 0;
  }
  // Review (has state) first, sorted by mastery asc; then new (no state).
  due.sort((a, b) => {
    const aNew = a.state ? 0 : 1;
    const bNew = b.state ? 0 : 1;
    if (aNew !== bNew) return aNew - bNew;
    return (a.mastery ?? 0) - (b.mastery ?? 0);
  });
  return due;
}

// Published vocabulary, shared across users. Cache JSON rather than Map so
// Next's persistent cache retains the complete multilingual pool.
const getChoiceCatalog = unstable_cache(async (languages: ChoiceLanguage[], _variantsCacheKey: string) => {
  const catalog = await readChoiceCatalog(requireSql(), languages);
  return { pools: Object.fromEntries(catalog.pools), relations: catalog.relations };
}, ["study-choice-catalog-v2"], { tags: ["words"], revalidate: CATALOGUE_REVALIDATE_SECONDS });

/** The cards that can be asked, with their options. A card that cannot get
 * three fair ones is left out: one card must not fail the whole queue, and
 * released apps cannot show a question with fewer. */
export async function attachChoices(due: DueCard[]): Promise<DueCard[]> {
  if (!due.length) return due;
  const languages = [...new Set(due.map(d => d.word.target_language))].sort();
  // Always cached: the key carries the Australian variants, and a live read of
  // the whole catalogue per queue took ~10 s and timed out the apps.
  const { pools, relations } = await getChoiceCatalog(languages, australianVariantsCacheKey);
  const { generateMisspellings } = await import("./misspellings");
  const served: DueCard[] = [];
  for (const d of due) {
    const language = d.word.target_language;
    const pool = pools[language] ?? [];
    const self = pool.find(c => c.wordId === d.word.id);
    const target: TargetMeta = {
      cardId: d.word.id, wordId: d.word.id, word: d.word.word, back: d.word.word,
      category: d.word.category, pos: self?.pos ?? "", cefr: self?.cefr ?? null,
      pronunciation: d.word.pronunciation, language, gloss: self?.gloss ?? d.word.chinese,
      exclusions: self?.exclusions ?? [], deckKey: d.card.deck_key,
    };
    const answer = candidateWord(target);
    // Preserve the same exclusion boundary when a client tops up an old cache.
    d.choiceExclusions = [...new Set([
      ...(target.exclusions ?? []),
      ...pool.filter(c => choicesConflict(answer, candidateWord(c))).map(c => c.back),
    ])];
    answer.exclusions = d.choiceExclusions;
    const reserve = choiceReserve.map(w => {
      const live = pool.find(c => c.wordId === w.wordId && c.language === w.language);
      return { ...w, gloss: [w.gloss, live?.gloss].filter(Boolean).join(" / "), exclusions: [...(w.exclusions ?? []), ...(live?.exclusions ?? [])], tier: 4, weight: 1 };
    });
    const candidates = prepareChoiceCandidates(answer, [...buildChoiceCandidates(target, pool, relations), ...reserve]);
    // Only a user-made card: the catalogue's own capitals ("ATM") are deliberate.
    d.choiceCandidates = self ? candidates
      : candidates.map(c => ({ ...c, label: matchLetterCase(answer.label, c.label) }));
    try {
      d.choices = assembleStudyChoices(answer, d.choiceCandidates, freshChoiceSeed());
    } catch (error) {
      if (!(error instanceof InsufficientChoicesError)) throw error;
      console.warn(`[study/queue] card left out. ${error.message}`);
      continue;
    }
    // The headword is what native clients grade; stale card backs must not
    // introduce a second spelling as an apparent wrong answer on the browser.
    d.card = { ...d.card, back: d.word.word };
    const misspells = generateMisspellings(d.card.back, 3);
    if (misspells.length) d.spellingChoices = shuffle([d.card.back, ...misspells]);
    served.push(d);
  }
  return served;
}

function requireSql() {
  const sql = getSql();
  if (!sql) throw new Error("DATABASE_URL is not configured.");
  return sql;
}

export interface QueueFilter {
  /** Restrict to words with `cefr_level` in this set. Empty/undefined = no filter. */
  cefr?: string[];
  /** Restrict to words that have ALL of these tags. */
  tags?: string[];
  /** Restrict to words in any of these categories (words.category). */
  categories?: string[];
  /** Restrict to cards in any of these decks (cards.deck_key). Empty = no filter. */
  deckKeys?: string[];
  /**
   * Restrict to the words of one 個人詞表. The caller has already checked the
   * list is the user's and may be studied (lib/word-lists/policy.ts).
   */
  wordListId?: string;
  /**
   * Restrict to exactly these words — one 景點's (lib/travel/destinations.ts).
   * The caller has already checked the account may study the spot.
   */
  wordIds?: string[];
  /**
   * Words reviewed regardless of `categories`: due cards match when the
   * category is listed OR the word is. Never applies to new cards, and does
   * nothing without `categories` (no category filter already means every word).
   */
  reviewWordIds?: string[];
}

export type QueueMode = "new" | "review" | "both";

// "Due" = unseen cards (no user_cards row) + cards whose next_review_at ≤ now.
// `mode` selects which side of the queue to populate:
//   - "review": only due reviews (`uc.next_review_at <= now()`). `newLimit`
//     is ignored; `limit` caps the review pull.
//   - "new":    only never-seen cards. `limit` caps the new pull; the
//     `newLimit` argument is unused so the caller can pass anything.
//   - "both" (default, legacy): reviews first up to `limit`, then fill the
//     remainder with new cards up to `newLimit`.
export async function fetchDue(
  userId: string,
  limit = 20,
  newLimit = 10,
  filter: QueueFilter = {},
  mode: QueueMode = "both",
): Promise<DueCard[]> {
  const sql = requireSql();
  const cefr = (filter.cefr ?? []).filter((c) => /^[A-C][12]$/.test(c));
  const tags = (filter.tags ?? []).filter((t) => t.length > 0);
  const cats = (filter.categories ?? []).filter((c) => c.length > 0 && c !== "all");
  const decks = (filter.deckKeys ?? []).filter((d) => d.length > 0 && d !== "all");
  const hiddenJapanese = hiddenAustralianIds("zh-ja");
  const hiddenEnglish = hiddenAustralianIds("zh-en");
  const regionFilter = sql`
    AND ${australianRentalGate(sql, sql`c.word_id`)}
    ${hiddenJapanese.length ? sql`AND NOT (c.deck_key = 'image-ja' AND c.word_id = ANY(${hiddenJapanese}))` : sql``}
    ${hiddenEnglish.length ? sql`AND NOT (c.deck_key <> 'image-ja' AND c.word_id = ANY(${hiddenEnglish}))` : sql``}
  `;
  const listFilter = filter.wordListId
    ? sql`AND c.word_id IN (
        SELECT word_id FROM user_word_list_items WHERE list_id = ${filter.wordListId}::uuid
      )`
    : sql``;
  const wordIds = filter.wordIds;
  const wordFilter = wordIds ? sql`AND c.word_id = ANY(${wordIds})` : sql``;
  // Explicit personal lists and spot requests still teach the chosen word;
  // the automatic Australian new queue excludes Japan-specific references.
  const automaticNewFilter = filter.wordListId || wordIds
    ? sql``
    : sql`AND NOT (c.deck_key = 'image-en' AND c.word_id = ANY(${australianMainlineExcludedIds}))`;
  const reviewWordIds = (filter.reviewWordIds ?? []).filter((id) => id.length > 0);
  const reviewCatFilter = !cats.length
    ? sql``
    : reviewWordIds.length
    ? sql`AND (w.category = ANY(${cats}) OR c.word_id = ANY(${reviewWordIds}))`
    : sql`AND w.category = ANY(${cats})`;

  // Review queue: ordered by due date asc. The chinese display label comes
  // from a LATERAL pick of the first zh definition (sort_order asc).
  const reviewRows = mode === "new" ? [] : ((await sql`
    SELECT c.id, c.word_id, c.card_type, c.front, c.back, c.explanation, c.tags, c.deck_key,
           uc.user_id, uc.card_id, uc.status, uc.interval_days, uc.next_review_at,
           uc.review_count, uc.mistake_count, uc.last_rating, uc.last_reviewed_at,
           w.word AS w_word,
           COALESCE(wt.term, w.word) AS w_target_word,
           COALESCE(zh.definition, '') AS w_chinese,
           w.chinese_definition AS w_definition,
           w.image_url AS w_image,
           COALESCE(wt.pronunciation, wt.reading, w.pronunciation) AS w_pron,
           wt.reading AS w_reading,
           wt.reading_segments AS w_reading_segments,
           CASE WHEN c.deck_key = 'image-ja' THEN 'ja' ELSE 'en' END AS w_target_language,
           w.category AS w_category
    FROM user_cards uc
    JOIN cards c ON c.id = uc.card_id
    JOIN words w ON w.id = c.word_id
    LEFT JOIN word_terms wt
      ON wt.word_id = w.id
     AND wt.language = CASE WHEN c.deck_key = 'image-ja' THEN 'ja' ELSE 'en' END
    LEFT JOIN LATERAL (
      SELECT definition FROM word_definitions
      WHERE word_id = w.id AND language = 'zh'
      ORDER BY sort_order LIMIT 1
    ) zh ON true
    WHERE uc.user_id = ${userId}::uuid
      AND uc.next_review_at <= now()
      AND w.deleted_at IS NULL
      AND w.status = 'published'
      ${cefr.length ? sql`AND w.cefr_level = ANY(${cefr})` : sql``}
      ${tags.length
        ? sql`AND NOT EXISTS (
            SELECT t FROM unnest(${tags}::text[]) AS t
            WHERE NOT EXISTS (
              SELECT 1 FROM word_tags wt WHERE wt.word_id = w.id AND wt.tag_id = t
            )
          )`
        : sql``}
      ${reviewCatFilter}
      ${decks.length ? sql`AND c.deck_key = ANY(${decks})` : sql``}
      ${listFilter}
      ${wordFilter}
      ${regionFilter}
    ORDER BY uc.next_review_at ASC
    LIMIT ${limit}
  `) as unknown as Record<string, unknown>[]);

  // Pull in new (never-seen) cards. In "both" mode they fill the slack left
  // by reviews up to newLimit; in "new" mode `limit` is the cap directly.
  const newBudget =
    mode === "new"
      ? limit
      : mode === "review"
      ? 0
      : Math.min(Math.max(0, limit - reviewRows.length), newLimit);
  const newRows = newBudget > 0 ? ((await sql`
    SELECT c.id, c.word_id, c.card_type, c.front, c.back, c.explanation, c.tags, c.deck_key,
           w.word AS w_word,
           COALESCE(wt.term, w.word) AS w_target_word,
           COALESCE(zh.definition, '') AS w_chinese,
           w.chinese_definition AS w_definition,
           w.image_url AS w_image,
           COALESCE(wt.pronunciation, wt.reading, w.pronunciation) AS w_pron,
           wt.reading AS w_reading,
           wt.reading_segments AS w_reading_segments,
           CASE WHEN c.deck_key = 'image-ja' THEN 'ja' ELSE 'en' END AS w_target_language,
           w.category AS w_category
    FROM cards c
    JOIN words w ON w.id = c.word_id
    LEFT JOIN word_terms wt
      ON wt.word_id = w.id
     AND wt.language = CASE WHEN c.deck_key = 'image-ja' THEN 'ja' ELSE 'en' END
    LEFT JOIN LATERAL (
      SELECT definition FROM word_definitions
      WHERE word_id = w.id AND language = 'zh'
      ORDER BY sort_order LIMIT 1
    ) zh ON true
    WHERE NOT EXISTS (
      SELECT 1 FROM user_cards uc
      WHERE uc.user_id = ${userId}::uuid AND uc.card_id = c.id
    )
      AND w.deleted_at IS NULL
      AND w.status = 'published'
      ${cefr.length ? sql`AND w.cefr_level = ANY(${cefr})` : sql``}
      ${tags.length
        ? sql`AND NOT EXISTS (
            SELECT t FROM unnest(${tags}::text[]) AS t
            WHERE NOT EXISTS (
              SELECT 1 FROM word_tags wt WHERE wt.word_id = w.id AND wt.tag_id = t
            )
          )`
        : sql``}
      ${cats.length ? sql`AND w.category = ANY(${cats})` : sql``}
      ${decks.length ? sql`AND c.deck_key = ANY(${decks})` : sql``}
      ${listFilter}
      ${wordFilter}
      ${regionFilter}
      ${automaticNewFilter}
    ORDER BY c.id ASC
    LIMIT ${newBudget}
  `) as unknown as Record<string, unknown>[]) : [];

  function rowToDue(r: Record<string, unknown>, hasState: boolean): DueCard {
    const card: CardRow = {
      id: Number(r.id),
      word_id: String(r.word_id),
      card_type: String(r.card_type),
      front: String(r.front),
      back: String(r.back),
      explanation: (r.explanation as string | null) ?? null,
      tags: (r.tags as string[]) ?? [],
      deck_key: String(r.deck_key),
    };
    const state: UserCardRow | null = hasState
      ? {
          user_id: String(r.user_id),
          card_id: Number(r.card_id),
          status: r.status as Status,
          interval_days: Number(r.interval_days),
          next_review_at: String(r.next_review_at),
          review_count: Number(r.review_count),
          mistake_count: Number(r.mistake_count),
          last_rating: (r.last_rating as Rating | null) ?? null,
          last_reviewed_at: (r.last_reviewed_at as string | null) ?? null,
        }
      : null;
    const chinese = String(r.w_chinese);
    const word = {
      id: card.word_id,
      word: String(r.w_target_word ?? r.w_word),
      chinese,
      definition: hintDefinition(chinese, r.w_definition as string | null, String(r.w_target_word ?? r.w_word)),
      image_url: String(r.w_image),
      pronunciation: String(r.w_pron),
      reading: r.w_reading ? String(r.w_reading) : undefined,
      readingSegments: (r.w_reading_segments as FuriganaSegment[] | null) ?? undefined,
      target_language: (r.w_target_language === "ja" ? "ja" : "en") as "en" | "ja",
      category: String(r.w_category),
    };
    return { card, state, word };
  }

  return [
    ...reviewRows.map((r) => rowToDue(r, true)),
    ...newRows.map((r) => rowToDue(r, false)),
  ];
}

export async function upsertReview(
  userId: string,
  cardId: number,
  next: {
    status: Status;
    intervalDays: number;
    nextReviewAt: Date;
    rating: Rating;
  },
  isMistake: boolean,
) {
  const sql = requireSql();
  await sql`
    INSERT INTO user_cards (
      user_id, card_id, status, interval_days, next_review_at,
      review_count, mistake_count, last_rating, last_reviewed_at, updated_at
    ) VALUES (
      ${userId}::uuid, ${cardId}, ${next.status}, ${next.intervalDays}, ${next.nextReviewAt.toISOString()},
      1, ${isMistake ? 1 : 0}, ${next.rating}, now(), now()
    )
    ON CONFLICT (user_id, card_id) DO UPDATE SET
      status         = EXCLUDED.status,
      interval_days  = EXCLUDED.interval_days,
      next_review_at = EXCLUDED.next_review_at,
      review_count   = user_cards.review_count + 1,
      mistake_count  = user_cards.mistake_count + ${isMistake ? 1 : 0},
      last_rating    = EXCLUDED.last_rating,
      last_reviewed_at = now(),
      updated_at     = now()
  `;
}

// Lite per-word mastery snapshot joined into getCardById (saves a round trip
// in the answer hot path — decay is applied by the caller).
export interface CardMasteryRow {
  mastery: number;
  last_reviewed_at: string | null;
  review_count: number;
}
export type CardWithMastery = DueCard & { masteryRow: CardMasteryRow | null };

// Single-query fetch of a card + its SRS state + the word + the user's current
// mastery row, so the answer endpoint needs one read instead of two.
export async function getCardById(cardId: number, userId: string): Promise<CardWithMastery | null> {
  const sql = requireSql();
  const rows = (await sql`
    SELECT c.id, c.word_id, c.card_type, c.front, c.back, c.explanation, c.tags, c.deck_key,
           uc.user_id, uc.card_id, uc.status, uc.interval_days, uc.next_review_at,
           uc.review_count, uc.mistake_count, uc.last_rating, uc.last_reviewed_at,
           w.word AS w_word,
           COALESCE(wt.term, w.word) AS w_target_word,
           COALESCE(zh.definition, '') AS w_chinese,
           w.chinese_definition AS w_definition,
           w.image_url AS w_image,
           COALESCE(wt.pronunciation, wt.reading, w.pronunciation) AS w_pron,
           wt.reading AS w_reading,
           wt.reading_segments AS w_reading_segments,
           CASE WHEN c.deck_key = 'image-ja' THEN 'ja' ELSE 'en' END AS w_target_language,
           w.category AS w_category,
           uw.mastery::float8 AS uw_mastery,
           uw.last_reviewed_at AS uw_last_reviewed,
           uw.review_count AS uw_review_count
    FROM cards c
    LEFT JOIN user_cards uc ON uc.card_id = c.id AND uc.user_id = ${userId}::uuid
    JOIN words w ON w.id = c.word_id
    LEFT JOIN word_terms wt
      ON wt.word_id = w.id
     AND wt.language = CASE WHEN c.deck_key = 'image-ja' THEN 'ja' ELSE 'en' END
    LEFT JOIN user_words uw
      ON uw.user_id = ${userId}::uuid
     AND uw.word_id = c.word_id
     AND uw.target_language = CASE WHEN c.deck_key = 'image-ja' THEN 'ja' ELSE 'en' END
    LEFT JOIN LATERAL (
      SELECT definition FROM word_definitions
      WHERE word_id = w.id AND language = 'zh'
      ORDER BY sort_order LIMIT 1
    ) zh ON true
    WHERE c.id = ${cardId}
    LIMIT 1
  `) as unknown as Record<string, unknown>[];
  if (rows.length === 0) return null;
  const r = rows[0];
  const hasState = r.user_id != null;
  return {
    card: {
      id: Number(r.id),
      word_id: String(r.word_id),
      card_type: String(r.card_type),
      front: String(r.front),
      back: String(r.back),
      explanation: (r.explanation as string | null) ?? null,
      tags: (r.tags as string[]) ?? [],
      deck_key: String(r.deck_key),
    },
    state: hasState
      ? {
          user_id: String(r.user_id),
          card_id: Number(r.card_id),
          status: r.status as Status,
          interval_days: Number(r.interval_days),
          next_review_at: String(r.next_review_at),
          review_count: Number(r.review_count),
          mistake_count: Number(r.mistake_count),
          last_rating: (r.last_rating as Rating | null) ?? null,
          last_reviewed_at: (r.last_reviewed_at as string | null) ?? null,
        }
      : null,
    word: {
      id: String(r.word_id),
      word: String(r.w_target_word ?? r.w_word),
      chinese: String(r.w_chinese),
      // The answer path does not render the word, but a `DueCard` that carries
      // a 釋義 only when `fetchDue` built it is a shape with two meanings.
      definition: hintDefinition(String(r.w_chinese), r.w_definition as string | null, String(r.w_target_word ?? r.w_word)),
      image_url: String(r.w_image),
      pronunciation: String(r.w_pron),
      reading: r.w_reading ? String(r.w_reading) : undefined,
      readingSegments: (r.w_reading_segments as FuriganaSegment[] | null) ?? undefined,
      target_language: (r.w_target_language === "ja" ? "ja" : "en") as "en" | "ja",
      category: String(r.w_category),
    },
    masteryRow:
      r.uw_mastery != null
        ? {
            mastery: Number(r.uw_mastery),
            last_reviewed_at: (r.uw_last_reviewed as string | null) ?? null,
            review_count: Number(r.uw_review_count),
          }
        : null,
  };
}

// Cached: 30s revalidate + tag `stats:<uid>` for invalidation on writes.
// `due` is time-sensitive (cards become due as `next_review_at` rolls), so
// 30s is the upper bound on staleness — a card that becomes due mid-window
// won't show in the chip until the next refresh. Acceptable for UI counts.
//
// Cache key includes a sorted categories list so different theme filters
// don't collide; same theme set always hits the same entry.
export function studyStats(
  userId: string,
  categories: string[] = [],
  deckKey = "image-en",
  /** Whose midnight `todayNew` rolls over at — lib/timezone.ts. */
  tz = "Asia/Taipei",
  /**
   * Words counted as due whatever their category — the queue's
   * `reviewWordIds`, so the due chip and the review it opens agree. Only
   * `due` widens: `total`, `seen` and `new` stay a statement about the themes.
   */
  dueWordIds: string[] = [],
) {
  const cats = (categories ?? [])
    .filter((c) => c.length > 0 && c !== "all")
    .sort();
  const alsoDue = cats.length ? [...dueWordIds].sort() : [];
  if (regionalCatalogueActive) return studyStatsRaw(userId, cats, deckKey, tz, alsoDue);
  return unstable_cache(
    () => studyStatsRaw(userId, cats, deckKey, tz, alsoDue),
    ["studyStats", userId, deckKey, cats.join(","), tz, alsoDue.join(","), australianVariantsCacheKey],
    { tags: [`stats:${userId}`], revalidate: 30 },
  )();
}

async function studyStatsRaw(
  userId: string,
  categories: string[],
  deckKey: string,
  tz: string,
  dueWordIds: string[],
) {
  const sql = requireSql();
  // Five COUNTs in parallel — postgres-js dispatches them on independent
  // connections so the wall time collapses from ~5 × round-trip to ~1 ×.
  // "Today" is the request's zone (lib/timezone.ts), the same calendar the
  // streak uses, so the chip / cap rolls over at the user's own midnight.
  //
  // We previously tried folding these into ONE query with FILTER aggregates
  // + a scalar subquery, but that shape blew up at runtime against the
  // Supabase pooler (200/500 on every call). Five-query parallel is the
  // known-good shape; the pool-deadlock risk that motivated the rewrite is
  // already neutralised by max=15 in lib/db.ts (peak fan-out here = 5).
  //
  // The optional `categories` filter is woven into every query rather than
  // applied once (CTE / outer JOIN), so each query stays self-contained
  // and the five-way parallel shape is preserved. The total query JOINs
  // cards → words; the four user_cards queries JOIN user_cards → cards →
  // words. The filter uses `category = ANY(...)` to match fetchDue.
  const cats = (categories ?? []).filter((c) => c.length > 0 && c !== "all");
  const catFilter = cats.length ? sql`AND w.category = ANY(${cats})` : sql``;
  const ucCatFilter = cats.length ? sql`AND w.category = ANY(${cats})` : sql``;
  const dueFilter =
    cats.length && dueWordIds.length
      ? sql`AND (w.category = ANY(${cats}) OR c.word_id = ANY(${dueWordIds}))`
      : ucCatFilter;
  const hiddenIds = hiddenAustralianIds(deckKey === "image-ja" ? "zh-ja" : "zh-en");
  const regionFilter = sql`AND ${australianRentalGate(sql, sql`c.word_id`)} ${hiddenIds.length ? sql`AND NOT (c.word_id = ANY(${hiddenIds}))` : sql``}`;
  // Keep already studied excluded words in total/seen so existing progress is
  // retained; omit only unseen exclusions from the automatic new count.
  const totalMainlineFilter = deckKey === "image-en" ? sql`
    AND (NOT (c.word_id = ANY(${australianMainlineExcludedIds})) OR EXISTS (
      SELECT 1 FROM user_cards uc WHERE uc.user_id = ${userId}::uuid AND uc.card_id = c.id
    ))` : sql``;
  // A withdrawn word keeps its user_cards row, but fetchDue never serves it:
  // counted as due, it opens an empty review that can't be finished.
  // `todayNew` leaves this out on purpose. It records what was learned today,
  // and withdrawing a word doesn't undo that.
  const servedFilter = sql`AND w.deleted_at IS NULL AND w.status = 'published'`;
  const [totalRows, seenRows, dueRows, todayNewRows, byStatus] = await Promise.all([
    sql`
      SELECT count(*)::int AS total
      FROM cards c
      JOIN words w ON w.id = c.word_id
      WHERE c.deck_key = ${deckKey}
      ${servedFilter}
      ${catFilter}
      ${regionFilter}
      ${totalMainlineFilter}
    ` as Promise<{ total: number }[]>,
    sql`
      SELECT count(*)::int AS seen
      FROM user_cards uc
      JOIN cards c ON c.id = uc.card_id
      JOIN words w ON w.id = c.word_id
      WHERE uc.user_id = ${userId}::uuid
        AND c.deck_key = ${deckKey}
      ${servedFilter}
      ${ucCatFilter}
      ${regionFilter}
    ` as Promise<{ seen: number }[]>,
    sql`
      SELECT count(*)::int AS due
      FROM user_cards uc
      JOIN cards c ON c.id = uc.card_id
      JOIN words w ON w.id = c.word_id
      WHERE uc.user_id = ${userId}::uuid AND uc.next_review_at <= now()
        AND c.deck_key = ${deckKey}
      ${servedFilter}
      ${dueFilter}
      ${regionFilter}
    ` as Promise<{ due: number }[]>,
    sql`
      SELECT count(*)::int AS "todayNew"
      FROM user_cards uc
      JOIN cards c ON c.id = uc.card_id
      JOIN words w ON w.id = c.word_id
      WHERE uc.user_id = ${userId}::uuid
        AND c.deck_key = ${deckKey}
        AND (uc.created_at AT TIME ZONE ${tz})::date
          = (now() AT TIME ZONE ${tz})::date
      ${ucCatFilter}
      ${regionFilter}
    ` as Promise<{ todayNew: number }[]>,
    sql`
      SELECT uc.status, count(*)::int AS c
      FROM user_cards uc
      JOIN cards c ON c.id = uc.card_id
      JOIN words w ON w.id = c.word_id
      WHERE uc.user_id = ${userId}::uuid
        AND c.deck_key = ${deckKey}
      ${servedFilter}
      ${ucCatFilter}
      ${regionFilter}
      GROUP BY uc.status
    ` as Promise<{ status: Status; c: number }[]>,
  ]);
  const total = totalRows[0].total;
  const seen = seenRows[0].seen;
  const due = dueRows[0].due;
  const todayNew = todayNewRows[0].todayNew;
  const newCount = total - seen;
  return { total, seen, due, new: newCount, todayNew, byStatus };
}

// Per-category dictionary completion. `total` = published cards in the
// category; `seen` = those the user has a user_cards row for (i.e. has
// studied at least once). Powers the Progress tab's completion % +
// category breakdown — a single grouped LEFT JOIN, deliberately NOT the
// FILTER-aggregate-with-subquery shape that broke the pooler in
// studyStatsRaw (see note above).
export interface CategoryProgressRow {
  category: string;
  total: number;
  seen: number;
}

export function categoryProgress(
  userId: string,
  deckKey = "image-en",
): Promise<CategoryProgressRow[]> {
  if (regionalCatalogueActive) return categoryProgressRaw(userId, deckKey);
  return unstable_cache(
    () => categoryProgressRaw(userId, deckKey),
    ["categoryProgress", userId, deckKey, australianVariantsCacheKey],
    { tags: [`stats:${userId}`], revalidate: 30 },
  )();
}

async function categoryProgressRaw(
  userId: string,
  deckKey: string,
): Promise<CategoryProgressRow[]> {
  const sql = requireSql();
  const hiddenIds = hiddenAustralianIds(deckKey === "image-ja" ? "zh-ja" : "zh-en");
  const regionFilter = sql`AND ${australianRentalGate(sql, sql`c.word_id`)} ${hiddenIds.length ? sql`AND NOT (c.word_id = ANY(${hiddenIds}))` : sql``}`;
  const progressMainlineFilter = deckKey === "image-en"
    ? sql`AND (NOT (c.word_id = ANY(${australianMainlineExcludedIds})) OR uc.card_id IS NOT NULL)`
    : sql``;
  return sql<CategoryProgressRow[]>`
    SELECT w.category                 AS category,
           count(*)::int              AS total,
           count(uc.card_id)::int     AS seen
    FROM cards c
    JOIN words w ON w.id = c.word_id
    LEFT JOIN user_cards uc
      ON uc.card_id = c.id AND uc.user_id = ${userId}::uuid
    WHERE w.deleted_at IS NULL AND w.status = 'published'
      AND c.deck_key = ${deckKey}
      ${regionFilter}
      ${progressMainlineFilter}
    GROUP BY w.category
  `;
}
