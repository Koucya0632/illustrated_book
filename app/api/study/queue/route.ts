import { NextResponse } from "next/server";
import { createScopedStudyQueueRoute } from "@/lib/scoped-study-queue-route";
import { scopedAtlasEnabled } from "@/lib/scoped-atlas-availability";
import { getVerifiedScopedSession } from "@/lib/scoped-auth-session";
import { scopedSessionActive } from "@/lib/scoped-session-db";
import { getSql } from "@/lib/db";
import { parseIntParam } from "@/lib/http/int-param";
import { australianImage, australianStudyHint, australianVariant } from "@/lib/australian-word-variants";
import { textPracticeCue, usesTextPractice } from "@/lib/australian-text-practice";
import { australianDefinition } from "@/lib/australian-definition-corrections";
import { toZhHans } from "@/lib/opencc";
import { readTimezone } from "@/lib/timezone";
import { getCurrentUserIdFast } from "@/lib/current-user";
import {
  attachChoices,
  attachMasteryAndSort,
  fetchDue,
  studyStats,
  type QueueMode,
  type DueCard,
} from "@/lib/cards-db";
import {
  fetchAtlasDue,
  atlasStudyStats,
  fetchSavedCommunityDue,
  savedCommunityStats,
  savedCommunityNewCount,
  savedCommunityDueCount,
} from "@/lib/atlas-db";
import { atlasPublicImageUrl } from "@/lib/atlas/storage";
import { createAtlasImageSignedUrlsBatch } from "@/lib/atlas/storage";
import { getAllMastery, getSettings } from "@/lib/users-db";
import { localizeStudyQueue } from "@/lib/study-localize";
import { fetchStudyExamples } from "@/lib/study-examples";
import { resolveDirectionThemeScope } from "@/lib/study-sources";
import { applyMembershipStudyScope, checkStudySpot, studySpotWordIds } from "@/lib/study-membership";
import { getLockedAtlasItemIds, getMembershipAccess } from "@/lib/atlas/entitlement";
import { studyDeckFor, targetLanguageFor, type UiLang } from "@/lib/settings";
import { getWordList, wordListIndex } from "@/lib/word-lists/db";
import { checkStudyList, wordListLimits } from "@/lib/word-lists/policy";
import { pickAtlasDefinition, pickAtlasGloss } from "@/lib/atlas/gloss";
import { hintDefinition } from "@/lib/study-hint";
import { readLang, readLearningDirection } from "@/lib/cache-headers";
import { legacyTextCueUrl } from "@/lib/australian-legacy-practice";
import { compressedJson } from "@/lib/http/compress";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const scopedQueue = createScopedStudyQueueRoute({
  includePublishedBaseline: true,
  enabled: scopedAtlasEnabled,
  authenticatedSession: getVerifiedScopedSession,
  sessionActive: scopedSessionActive,
  sql: getSql,
  answerSigningKey: () => process.env.ATLAS_SCOPED_ANSWER_SIGNING_KEY ?? "",
});

function addStats(
  a: Awaited<ReturnType<typeof studyStats>>,
  b: Awaited<ReturnType<typeof atlasStudyStats>>,
  community: { total: number; seen: number; due: number; new: number },
) {
  const byStatus = new Map<string, number>();
  for (const row of a.byStatus ?? []) byStatus.set(row.status, (byStatus.get(row.status) ?? 0) + row.c);
  for (const row of b.byStatus ?? []) byStatus.set(row.status, (byStatus.get(row.status) ?? 0) + row.c);
  return {
    total: a.total + b.total + community.total,
    seen: a.seen + b.seen + community.seen,
    due: a.due + b.due + community.due,
    new: a.new + b.new + community.new,
    todayNew: a.todayNew + b.todayNew,
    byStatus: Array.from(byStatus, ([status, c]) => ({ status, c })),
  };
}

async function atlasDueToStudyQueue(
  userId: string,
  due: Awaited<ReturnType<typeof fetchAtlasDue>>,
  uiLang: UiLang,
): Promise<DueCard[]> {
  // One batched signed-URL request for the whole queue, instead of one storage
  // round-trip per card.
  const signed = await createAtlasImageSignedUrlsBatch(
    due.map((row) => ({
      imagePath: row.image.original_path,
      thumbPath: row.image.thumb_path,
    })),
  );
  return due.map((row, i) => {
    const urls = signed[i];
    const gloss = pickAtlasGloss(row.item, uiLang);
    // Same rule as the catalogue (lib/study-hint.ts): the 釋義 rides along only
    // when it says something the gloss does not. pickAtlasGloss already returns
    // the definition in monolingual mode, so that case drops out on its own —
    // the two modules agree because they ask the same function.
    const definition = pickAtlasDefinition(row.item, uiLang);
    return {
      card: {
        id: `atlas:${row.card.id}`,
        word_id: `atlas:${row.item.id}`,
        card_type: row.card.card_type === "image_recall" ? "回想卡" : "單字卡",
        front: row.card.front_text ?? gloss,
        back: row.item.lemma,
        explanation: row.card.explanation ?? definition,
        tags: ["custom", "atlas"],
        deck_key: row.item.target_language === "ja" ? "image-ja" : "image-en",
      },
      state: row.state
        ? {
            user_id: userId,
            card_id: `atlas:${row.card.id}`,
            status: row.state.status,
            interval_days: row.state.interval_days,
            next_review_at: row.state.next_review_at,
            review_count: row.state.review_count,
            mistake_count: row.state.mistake_count,
            last_rating: row.state.last_rating,
            last_reviewed_at: row.state.last_reviewed_at,
          }
        : null,
      word: {
        id: `atlas:${row.item.id}`,
        word: row.item.lemma,
        chinese: gloss,
        definition: hintDefinition(gloss, definition),
        image_url: urls.thumbUrl || urls.imageUrl,
        pronunciation: row.item.pronunciation ?? "",
        reading: row.item.reading ?? undefined,
        target_language: row.item.target_language,
        category: "custom",
      },
      choices: undefined,
      spellingChoices: undefined,
      mastery: Math.round(row.mastery),
    };
  });
}

/**
 * Saved community items as study cards (docs/COMMUNITY_ATLAS_PLAN.md).
 *
 * Mirrors atlasDueToStudyQueue but sources from atlas_saved_cards. Images are
 * already public, so no signed URLs. Card ids are prefixed `saved:` so the
 * answer route can tell which table a rating belongs to.
 */
function savedCommunityToStudyQueue(
  userId: string,
  due: Awaited<ReturnType<typeof fetchSavedCommunityDue>>,
): DueCard[] {
  return due.map((row) => ({
    card: {
      id: `saved:${row.id}`,
      word_id: `saved:${row.public_item_id}`,
      card_type: row.card_type === "image_recall" ? "回想卡" : "單字卡",
      front: row.display_zh_hant,
      back: row.lemma,
      explanation: null,
      tags: ["community", "atlas"],
      deck_key: row.target_language === "ja" ? "image-ja" : "image-en",
    },
    state: {
      user_id: userId,
      card_id: `saved:${row.id}`,
      status: row.status,
      interval_days: row.interval_days,
      next_review_at: row.next_review_at,
      review_count: row.review_count,
      mistake_count: row.mistake_count,
      last_rating: null,
      last_reviewed_at: null,
    },
    word: {
      id: `saved:${row.public_item_id}`,
      word: row.lemma,
      chinese: row.display_zh_hant,
      image_url: atlasPublicImageUrl(row.image_public_path) ?? "",
      pronunciation: "",
      reading: undefined,
      target_language: row.target_language,
      category: "community",
    },
    choices: undefined,
    spellingChoices: undefined,
    mastery: Math.round(row.mastery),
  })) as DueCard[];
}

export async function GET(req: Request) {
  const scoped = await scopedQueue(req);
  if (scoped) return scoped;
  const t0 = performance.now();
  // Best-effort early bail: if the browser already gave up on this request
  // (page nav, tab close, double-click), don't bother spinning up the
  // Promise.all of DB work. Saves Supabase compute and reduces the
  // "status 0, 0ms" pattern in Vercel logs.
  if (req.signal.aborted) return new NextResponse(null, { status: 499 });

  const userId = await getCurrentUserIdFast();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { searchParams } = new URL(req.url);
  // Hard ceiling matches DAILY_GOAL_MAX in lib/settings.ts so a user who
  // sets dailyGoal=100 gets all 100 (used as new-card cap or review batch).
  const limit = parseIntParam(searchParams.get("limit"), 20);
  const newLimit = parseIntParam(searchParams.get("new"), 10, { min: 0 });
  // Comma-separated lists, e.g. `?cefr=A1,A2&tags=daily-life,kitchen`.
  // fetchDue validates CEFR strictly; tags are passed through (free-form).
  const cefr = (searchParams.get("cefr") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const tags = (searchParams.get("tags") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  // Multi-theme study filter: comma-separated category ids (words.category).
  // Empty list = no filter. Legacy "all" sentinel still stripped for safety
  // — clients used to send it as a single value.
  const categories = (searchParams.get("category") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s && s !== "all");
  // Mode: "new" (only first-time cards), "review" (only due reviews), or
  // "both" (legacy mixed queue). Unknown values fall back to "both".
  const modeParam = (searchParams.get("mode") ?? "both").trim();
  const mode: QueueMode =
    modeParam === "new" || modeParam === "review" ? modeParam : "both";

  // Which sources the selection admits — see `lib/study-sources.ts`, which owns
  // the rules and is tested by calling them.
  const reviewOnly = mode === "review";
  // What the user picked, then what this account may study
  // (tuji@1b8fac93:docs/MEMBERSHIP_ENGINEERING_CHECKLIST.md §3; no-op under policy v1).
  const access = await getMembershipAccess(userId);
  // `?list=<id>`: study one 個人詞表. It replaces the theme selection — a list
  // is official words only, so 自製 and 物見 sources are off, and the words
  // themselves are the filter (no category narrowing on top).
  const listParam = (searchParams.get("list") ?? "").trim();
  let wordListId: string | undefined;
  if (listParam) {
    const list = /^[0-9a-f-]{36}$/i.test(listParam) ? await getWordList(userId, listParam) : null;
    if (!list) return NextResponse.json({ error: "not_found" }, { status: 404 });
    const locked = (await wordListIndex(userId, list)) >= wordListLimits(access).lists;
    const refusal = checkStudyList(access, locked);
    if (refusal) {
      return NextResponse.json(
        { error: refusal.error, upgradeTo: refusal.upgradeTo },
        { status: refusal.status },
      );
    }
    wordListId = list.id;
  }
  // `?spot=<id>`: study one 景點 (lib/travel/destinations.ts). Like a list, the
  // spot's words are the whole filter and 自製 and 物見 are off. Unlike a list
  // it is not the user's own, so the gate is the spot's: a non-member may study
  // a free spot and no other. `list` wins when both are sent.
  const spotParam = wordListId ? "" : (searchParams.get("spot") ?? "").trim();
  let spotWordIds: string[] | undefined;
  if (spotParam) {
    const ids = studySpotWordIds(spotParam);
    if (!ids) return NextResponse.json({ error: "not_found" }, { status: 404 });
    const refusal = checkStudySpot(access, spotParam);
    if (refusal) {
      return NextResponse.json(
        { error: refusal.error, upgradeTo: refusal.upgradeTo },
        { status: refusal.status },
      );
    }
    spotWordIds = ids;
  }


  try {
    // The selected learning direction determines both the card deck and the
    // independent mastery namespace, so resolve settings before queue work.
    const tDb = performance.now();
    const settings = await getSettings(userId);
    // Gloss language follows the live UI language: ?lang= wins over the stored
    // setting so a just-switched uiLang isn't stuck on the debounced save.
    const uiLang = readLang(req, settings.uiLang);
    // And the deck follows the live direction, for the same reason: a queue
    // fetched in the seconds after a 學習語言 switch would otherwise be built
    // from the deck the user just left.
    const direction = readLearningDirection(req, settings.learningDirection);
    const { publicCategories, wantsCustom, wantsCommunity, shouldFetchPublic, reviewWordIds } =
      wordListId || spotWordIds
        ? {
            publicCategories: [],
            wantsCustom: false,
            wantsCommunity: false,
            shouldFetchPublic: true,
            reviewWordIds: undefined,
          }
        : applyMembershipStudyScope(resolveDirectionThemeScope(categories, reviewOnly, direction), access);
    const directionDeck = studyDeckFor(direction);
    const targetLanguage = targetLanguageFor(direction);
    // Learning direction is authoritative. Legacy client deck filters must
    // never widen a Japanese queue back to all decks when they disagree.
    const effectiveDecks = [directionDeck];
    // 景點 are 日文 only, as /api/travel is: the same ids in the English deck
    // would be a spot nobody was shown.
    if (spotWordIds && targetLanguage !== "ja") {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    // Items over the slot cap after Pro ended (v2); [] and no query under v1.
    const lockedItemIds = wantsCustom ? await getLockedAtlasItemIds(userId) : [];
    const [
      queue,
      stats,
      masteryRows,
      atlasQueue,
      customStats,
      savedQueue,
      savedStats,
      savedNew,
      savedDue,
    ] = await Promise.all([
      shouldFetchPublic
        ? fetchDue(
            userId,
            limit,
            newLimit,
            {
              cefr,
              tags,
              categories: publicCategories,
              deckKeys: effectiveDecks,
              wordListId,
              wordIds: spotWordIds,
              reviewWordIds,
            },
            mode,
          )
        : Promise.resolve([]),
      shouldFetchPublic
        ? studyStats(userId, publicCategories, directionDeck, readTimezone(req), reviewWordIds)
        : Promise.resolve({ total: 0, seen: 0, due: 0, new: 0, todayNew: 0, byStatus: [] }),
      getAllMastery(userId, targetLanguage),
      wantsCustom
        ? fetchAtlasDue(userId, limit, mode, targetLanguage, lockedItemIds)
        : Promise.resolve([]),
      wantsCustom
        ? atlasStudyStats(userId, targetLanguage, lockedItemIds, readTimezone(req))
        : Promise.resolve({ total: 0, seen: 0, due: 0, new: 0, todayNew: 0, byStatus: [] }),
      wantsCommunity
        ? fetchSavedCommunityDue(userId, limit, mode, targetLanguage)
        : Promise.resolve([]),
      wantsCommunity
        ? savedCommunityStats(userId, targetLanguage)
        : Promise.resolve({ total: 0, seen: 0 }),
      wantsCommunity ? savedCommunityNewCount(userId, targetLanguage) : Promise.resolve(0),
      wantsCommunity ? savedCommunityDueCount(userId, targetLanguage) : Promise.resolve(0),
    ]);
    const dbMs = Math.round(performance.now() - tDb);

    if (req.signal.aborted) return new NextResponse(null, { status: 499 });

    const tMastery = performance.now();
    await attachMasteryAndSort(userId, queue, masteryRows);
    const masteryMs = Math.round(performance.now() - tMastery);

    // A custom item can carry more than one card (image_recall + flashcard),
    // but the unified study flow reviews a word once and the queue is keyed by
    // word_id client-side. Collapse to one card per item — keep the first,
    // since fetchAtlasDue orders in-progress reviews ahead of new cards, so we
    // retain the card already being reviewed rather than resetting to a 新卡.
    const seenItemIds = new Set<string>();
    const dedupedAtlasQueue = atlasQueue.filter((row) => {
      if (seenItemIds.has(row.item.id)) return false;
      seenItemIds.add(row.item.id);
      return true;
    });

    const tLocalize = performance.now();
    const atlasStudyQueue = wantsCustom
      ? await atlasDueToStudyQueue(userId, dedupedAtlasQueue, uiLang)
      : [];
    const localizedPublic = (await localizeStudyQueue(queue, uiLang)).map((item) => {
      const variant = australianVariant(item.word.id, direction);
      const textPromptOnly = usesTextPractice(item.word.id, direction);
      const image = australianImage(item.word.id, direction);
      const legacyCue = legacyTextCueUrl(req.url, item.word.id, direction, uiLang);
      const prompt = textPracticeCue(item.word.id, direction, uiLang, item.word.chinese);
      const correctedDefinition = image || variant || textPromptOnly ? australianDefinition(item.word.id, direction, uiLang) : undefined;
      const correctedGloss = uiLang === "en" && correctedDefinition ? correctedDefinition : prompt;
      if (!variant) {
        return image || legacyCue || textPromptOnly || correctedDefinition ? { ...item, word: { ...item.word, chinese: correctedGloss, ...(correctedDefinition ? { definition: hintDefinition(correctedGloss, correctedDefinition) } : {}), ...(image || legacyCue ? { image_url: legacyCue ?? image } : {}), ...(textPromptOnly ? { text_prompt_only: true } : {}) } } : item;
      }
      const gloss = uiLang === "zh-Hans" ? toZhHans(variant.gloss["zh-Hant"]) : variant.gloss[uiLang];
      const variantPrompt = textPracticeCue(item.word.id, direction, uiLang, gloss);
      const variantGloss = uiLang === "en" && correctedDefinition ? correctedDefinition : variantPrompt;
      return {
        ...item,
        card: { ...item.card, back: variant.headword },
        word: {
          ...item.word,
          word: variant.headword,
          chinese: variantGloss,
          image_url: legacyCue ?? variant.imageUrl,
          ...(textPromptOnly ? { text_prompt_only: true } : {}),
          pronunciation: variant.pronunciation,
          definition: correctedDefinition ? hintDefinition(variantGloss, correctedDefinition) : australianStudyHint(variant, uiLang, gloss),
        },
      };
    });
    const localizedAtlas = await localizeStudyQueue(atlasStudyQueue, uiLang);
    // Saved community cards carry the publisher's own gloss; they are not part
    // of the localizable dictionary, so they skip localizeStudyQueue.
    // One card per item, same reason as the atlas dedupe above.
    const seenSavedItems = new Set<string>();
    const localizedSaved = savedCommunityToStudyQueue(
      userId,
      savedQueue.filter((row) => {
        if (seenSavedItems.has(row.public_item_id)) return false;
        seenSavedItems.add(row.public_item_id);
        return true;
      }),
    );
    // New-learn leads with captured 自製 cards: appended last they'd be
    // sliced off whenever the public draw already fills `limit`, so a
    // just-captured word would never surface in 學新字.
    const localized = (mode === "new"
      ? localizedAtlas.concat(localizedSaved, localizedPublic)
      : localizedPublic.concat(localizedAtlas, localizedSaved)
    ).slice(0, limit);
    const localizeMs = Math.round(performance.now() - tLocalize);
    // Attach to the final queue, including custom and saved community words.
    const tChoices = performance.now();
    await attachChoices(localized);
    const choicesMs = Math.round(performance.now() - tChoices);

    // 聽句's payload. Only the public catalogue carries authored examples —
    // 自製圖鑑 and 物見 cards have none, which is why the listening question
    // needs a per-card fallback rather than a gate at the session's entrance.
    // One batched read for the slice actually being sent, after the limit.
    const publicIds = localized
      .filter((row) => row.word.category !== "custom" && row.word.category !== "community")
      .map((row) => row.word.id);
    const examplesByWord = await fetchStudyExamples(publicIds, targetLanguage);
    const withExamples = localized.map((row) => {
      const variant = australianVariant(row.word.id, direction);
      const examples = variant
        ? variant.examples.map((example) => ({
            sentence: example.en,
            cefrLevel: example.cefrLevel ?? null,
            audioUrls: example.audioUrls,
            mentionedWordIds: example.mentionedWordIds,
          }))
        : examplesByWord.get(row.word.id);
      return examples?.length ? { ...row, examples } : row;
    });

    const totalMs = Math.round(performance.now() - t0);
    // ~240 KB per call (examples and choices for every card), the largest
    // per-user response Cloud Run sends; compressedJson cuts what it bills.
    return compressedJson(
      {
        queue: withExamples,
        stats: addStats(stats, customStats, { ...savedStats, new: savedNew, due: savedDue }),
        communityStats: wantsCommunity ? savedStats : undefined,
      },
      req,
      {
        headers: {
          "Server-Timing": [
            `db;dur=${dbMs}`,
            `mastery;dur=${masteryMs}`,
            `choices;dur=${choicesMs}`,
            `localize;dur=${localizeMs}`,
            `total;dur=${totalMs}`,
          ].join(", "),
        },
      },
    );
  } catch (err) {
    // Surface a JSON error instead of letting Next return an opaque HTML 500.
    // Client (StudyClient.loadQueue) shows a coral banner; structured log
    // lets us correlate to Vercel runtime logs by userId + mode.
    //
    // Two-line emit: Vercel's MESSAGE column truncates ~50 chars, so the
    // postgres error message goes on its own line first.
    const e = err as Error & { code?: string; detail?: string; severity?: string };
    console.error(`[study/queue] ${e.message}`);
    console.error(`[study/queue] context`, {
      userId,
      mode,
      limit,
      newLimit,
      categories,
      code: e.code,
      severity: e.severity,
      detail: e.detail,
    });
    return NextResponse.json({ error: "queue_failed" }, { status: 500 });
  }
}
