// The official-atlas study gate (tuji@1b8fac93:docs/MEMBERSHIP_ENGINEERING_CHECKLIST.md §3).
//
// Under policy v2 a signed-in non-member may learn and review only the free
// series below and their own 自製圖鑑 cards; saved 物見 cards stay out of the
// queue. How many 自製圖鑑 cards that is belongs to the slot cap
// (getLockedAtlasItemIds: the newest 3 on a free account), not to this gate.
// Members, and everyone under v1, are untouched. Browsing (definitions,
// examples, audio) is never gated here — only study.
//
// Layered on top of resolveQueueThemeScope rather than folded into it: that
// module answers "which sources did the user pick", this one answers "which of
// those may this account study". The answer route asks canStudyCard, the same
// rule per card, so a stale client queue can't write progress the queue
// wouldn't have served.

import { AUSTRALIAN_RENTAL_CATEGORY } from "@/lib/australian-categories";
import type { MembershipPolicy, MembershipTier } from "@/lib/atlas/membership";
import { COMMUNITY_CATEGORY, CUSTOM_CATEGORY, type QueueThemeScope } from "@/lib/study-sources";
import { allTravelSpots, findTravelSpot } from "@/lib/travel/destinations";
import { upgradeTarget } from "@/lib/atlas/membership-limits";

/**
 * Category ids (words.category), not word lists: newly published words join automatically.
 *
 * All of the 留學生 主題組合 plus the original two (ADR-0020). Kept as its own list,
 * not derived from the preset: what is free is pricing, what is in a preset is
 * curation. Removing a theme from here takes its learned words out of a
 * non-member's reviews too.
 */
export const FREE_STUDY_CATEGORIES: readonly string[] = [
  AUSTRALIAN_RENTAL_CATEGORY,
  "fruits",
  "bedroom",
  "campus",
  "identity-documents",
  "bank",
  "postal-services",
  "station-commuting",
  "convenience-store",
];

/**
 * 景點 (lib/travel/destinations.ts) a non-member may study, by spot id, one in
 * every city. Its words belong to paid themes; they are free *here*, as this
 * spot's words, and nowhere else — the themes themselves stay locked.
 *
 * Kept beside the free themes for the same reason: what is free is pricing.
 */
export const FREE_STUDY_SPOTS: readonly string[] = [
  "odori-park", "otaru-canal", "hakodate-morning-market", "farm-tomita",
  "noboribetsu-onsen-town", "grand-hirafu", "sendai-castle-site", "matsushima-island-cruise",
  "nebuta-museum-wa-rasse", "ginzan-onsen-street", "zao-onsen", "kakunodate-samurai-district",
  "akihabara", "yokohama-chinatown", "komachi-dori", "hakone-yumoto", "nikko-toshogu",
  "kawagoe-ichibangai", "nagoya-castle", "kenrokuen", "takayama-sanmachi",
  "ogimachi-gassho-village", "oishi-park", "matsumoto-castle", "kyu-karuizawa-ginza", "murodo",
  "nishiki-market", "dotonbori", "nara-park", "kobe-port", "himeji-castle",
  "byodo-in-omotesando", "hiroshima-hondori", "miyajima-omotesando", "okayama-korakuen",
  "kurashiki-bikan", "tottori-sand-dunes", "shinmon-dori", "ritsurin-garden", "dogo-onsen",
  "awa-odori-kaikan-bizan", "hirome-market", "nakasu-yatai", "dazaifu-omotesando", "beppu-hells",
  "yunotsubo-kaido", "shinchi-chinatown", "kumamoto-castle", "tenmonkan", "kokusai-dori",
  "churaumi-aquarium", "manzamo", "kabira-bay",
];

/** Every word of every free spot. Follows the spot's word list, so re-curating the spot re-prices its words. */
export function freeSpotWordIds(): string[] {
  const ids = allTravelSpots()
    .filter((s) => FREE_STUDY_SPOTS.includes(s.id))
    .flatMap((s) => [...s.wordIds]);
  return [...new Set(ids)];
}

export interface StudyAccess {
  tier: MembershipTier;
  policy: MembershipPolicy;
}

function gated(access: StudyAccess): boolean {
  return access.policy === "v2" && access.tier === "free";
}

/**
 * Whether naming 自製圖鑑 as studyable would cost this account its free themes.
 *
 * Released apps narrow the saved pick to studyableCategories and fall back to
 * every free theme only when nothing is left. For a pick of locked themes plus
 * 自製圖鑑, "custom" would be what is left: a few cards in place of 8 themes.
 */
function onlyCustomWouldRemain(savedCategories: readonly string[]): boolean {
  const themes = savedCategories.filter((c) => c !== CUSTOM_CATEGORY && c !== COMMUNITY_CATEGORY);
  return savedCategories.includes(CUSTOM_CATEGORY) && themes.length > 0 &&
    !themes.some((c) => FREE_STUDY_CATEGORIES.includes(c));
}

/**
 * `savedCategories` is the account's stored pick. It only matters for the
 * accounts above: their app never sends "custom", so it is added here.
 */
export function applyMembershipStudyScope(
  scope: QueueThemeScope,
  access: StudyAccess,
  savedCategories: readonly string[] = [],
): QueueThemeScope {
  if (!gated(access)) return scope;
  // An empty publicCategories means "every category" to fetchDue — it must be
  // replaced by the whitelist, never passed through.
  const allowed =
    scope.publicCategories.length === 0
      ? [...FREE_STUDY_CATEGORIES]
      : scope.publicCategories.filter((c) => FREE_STUDY_CATEGORIES.includes(c));
  return {
    publicCategories: allowed,
    wantsCustom: scope.wantsCustom || (scope.shouldFetchPublic && onlyCustomWouldRemain(savedCategories)),
    wantsCommunity: false,
    shouldFetchPublic: scope.shouldFetchPublic && allowed.length > 0,
    // What was learned at a free spot comes back in the everyday review like
    // any other learned word; without this it would only ever be due on the
    // spot's own page, and look lost everywhere else.
    reviewWordIds: freeSpotWordIds(),
  };
}

export type StudySpotRefusal = {
  status: 402;
  error: "membership_required";
  upgradeTo: MembershipTier | null;
};

/**
 * Whether this account may study a 景點 (`/api/study/queue?spot=`). The caller
 * has already resolved the id; an unknown spot is its 404, not a refusal.
 */
export function checkStudySpot(access: StudyAccess, spotId: string): StudySpotRefusal | null {
  if (!gated(access) || FREE_STUDY_SPOTS.includes(spotId)) return null;
  return {
    status: 402,
    error: "membership_required",
    upgradeTo: upgradeTarget(access.tier, access.policy),
  };
}

/** A spot's words, or null when no spot has that id. */
export function studySpotWordIds(spotId: string): string[] | null {
  const spot = findTravelSpot(spotId);
  return spot ? [...spot.wordIds] : null;
}

/**
 * What a client should present as studyable, so locked themes can show a lock
 * instead of an empty queue. The same whitelist the gate enforces; null means
 * "every category" (members, and everyone under v1). 自製圖鑑 is named too,
 * except where that would take the free themes away (onlyCustomWouldRemain) or
 * the saved pick could not be read (null).
 */
export function studyableCategories(
  access: StudyAccess,
  savedCategories: readonly string[] | null,
): readonly string[] | null {
  if (!gated(access)) return null;
  if (savedCategories === null || onlyCustomWouldRemain(savedCategories)) return FREE_STUDY_CATEGORIES;
  return [...FREE_STUDY_CATEGORIES, CUSTOM_CATEGORY];
}

export function canStudyCard(
  access: StudyAccess,
  card:
    | { source: "public"; category: string | null; wordId?: string | null }
    | { source: "custom" | "community" },
): boolean {
  if (!gated(access)) return true;
  if (card.source === "custom") return true;
  if (card.source !== "public") return false;
  if (card.category !== null && FREE_STUDY_CATEGORIES.includes(card.category)) return true;
  // A free spot's words, whichever screen the answer comes from: the spot's
  // own session and the everyday review both write through here.
  return !!card.wordId && freeSpotWordIds().includes(card.wordId);
}
