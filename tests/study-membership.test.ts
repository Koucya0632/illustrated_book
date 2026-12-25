// Pins the official-atlas study gate (tuji@1b8fac93:docs/MEMBERSHIP_ENGINEERING_CHECKLIST.md
// §3). In v2 a signed-in non-member learns and reviews only the free themes
// (fruits, bedroom and all of the 留學生 主題組合 — ADR-0020), plus their own
// 自製圖鑑 cards within the slot cap (2026-12-25); saved 物見 cards stay out of
// the queue. Members and v1 are untouched.
//
// THE RED LINES:
//   - "No filter" must never widen a non-member to the whole catalogue. An empty
//     publicCategories list means ALL categories to fetchDue, so the gate has to
//     replace it with the whitelist, not pass it through.
//   - The answer route re-checks with the same rule, so a client (or a cached
//     queue from before the cutover) can't write progress the queue wouldn't serve.
//   - The whitelist is category ids, never a word count: new words published
//     into a free theme join automatically.

import assert from "node:assert/strict";
import test from "node:test";
import {
  FREE_STUDY_CATEGORIES,
  applyMembershipStudyScope,
  canStudyCard,
} from "../lib/study-membership";
import { resolveDirectionThemeScope, resolveQueueThemeScope } from "../lib/study-sources";

const free2 = { tier: "free" as const, policy: "v2" as const };
const life2 = { tier: "lifetime" as const, policy: "v2" as const };
const free1 = { tier: "free" as const, policy: "v1" as const };

const FREE = [
  "australia-housing",
  "bank",
  "bedroom",
  "campus",
  "convenience-store",
  "fruits",
  "identity-documents",
  "postal-services",
  "station-commuting",
];

test("the whitelist is fruits, bedroom and the 留學生 themes, by category id", () => {
  assert.deepEqual([...FREE_STUDY_CATEGORIES].sort(), FREE);
});

test("v1 and members pass through untouched", () => {
  const scope = resolveQueueThemeScope([], false);
  assert.deepEqual(applyMembershipStudyScope(scope, free1), scope);
  assert.deepEqual(applyMembershipStudyScope(scope, life2), scope);
});

test("v2 non-member with no filter gets exactly the whitelist, not everything", () => {
  const s = applyMembershipStudyScope(resolveQueueThemeScope([], false), free2);
  assert.deepEqual([...s.publicCategories].sort(), FREE);
  assert.equal(s.shouldFetchPublic, true);
  assert.equal(s.wantsCustom, true);
  assert.equal(s.wantsCommunity, false);
});

test("v2 non-member picking kitchen+fruits keeps only fruits", () => {
  const s = applyMembershipStudyScope(resolveQueueThemeScope(["kitchen", "fruits"], false), free2);
  assert.deepEqual(s.publicCategories, ["fruits"]);
  assert.equal(s.shouldFetchPublic, true);
});

test("v2 non-member picking only locked themes fetches nothing public", () => {
  const s = applyMembershipStudyScope(resolveQueueThemeScope(["kitchen"], false), free2);
  assert.equal(s.shouldFetchPublic, false);
});

test("v2 non-member review is limited to the whitelist too — other progress is kept, not reviewed", () => {
  const s = applyMembershipStudyScope(resolveQueueThemeScope([], true), free2);
  assert.deepEqual([...s.publicCategories].sort(), FREE);
  assert.equal(s.wantsCustom, true);
  assert.equal(s.wantsCommunity, false);
});

test("answer re-check: same rule, per card", () => {
  assert.equal(canStudyCard(free2, { source: "public", category: "fruits" }), true);
  assert.equal(canStudyCard(free2, { source: "public", category: "kitchen" }), false);
  assert.equal(canStudyCard(free2, { source: "custom" }), true);
  assert.equal(canStudyCard(free2, { source: "community" }), false);
  assert.equal(canStudyCard(life2, { source: "public", category: "kitchen" }), true);
  assert.equal(canStudyCard(free1, { source: "custom" }), true);
});

// ---- Wiring: both study routes go through the gate ----
import { readFileSync } from "node:fs";
const route = (p: string) => readFileSync(new URL(`../app/api/study/${p}/route.ts`, import.meta.url), "utf8");

test("the queue applies the gate on top of the user's theme scope", () => {
  assert.match(route("queue"), /applyMembershipStudyScope\(\s*resolveDirectionThemeScope\(/);
});

test("the answer route checks every source, and refuses with 200 — never a 4xx that wedges the iOS outbox", () => {
  const src = route("answer");
  assert.ok(src.includes('canStudyCard(access, { source: "custom" })'));
  assert.ok(src.includes('canStudyCard(access, { source: "community" })'));
  assert.ok(src.includes('canStudyCard(access, { source: "public"'));
  assert.match(src, /gated: "membership_required" \}, \{ status: 200 \}/);
});

// ---- What the client is told it may study (so locked themes show a lock) ----
import { studyableCategories } from "../lib/study-membership";

test("clients are told the whitelist only when the gate applies; null means everything", () => {
  assert.deepEqual([...(studyableCategories(free2, []) ?? [])].sort(), [...FREE, "custom"].sort());
  assert.equal(studyableCategories(free1, []), null);
  assert.equal(studyableCategories(life2, []), null);
});

test("the entitlement snapshot carries it, from the same rule as the gate", () => {
  const src = readFileSync(new URL("../lib/atlas/entitlement.ts", import.meta.url), "utf8");
  assert.match(src, /studyableCategories: studyableCategories\(/);
});


test("regional-only selections do not widen new learning; review remains global", () => {
 const filtered=resolveDirectionThemeScope(["australia-housing"],false,"zh-ja");
 assert.deepEqual(filtered,{publicCategories:[],wantsCustom:false,wantsCommunity:false,shouldFetchPublic:false});
 assert.equal(applyMembershipStudyScope(filtered,free2).shouldFetchPublic,false);
 assert.equal(resolveDirectionThemeScope(["australia-housing"],true,"zh-ja").shouldFetchPublic,true);
 const community=resolveDirectionThemeScope(["australia-housing","community"],false,"zh-ja");
 assert.equal(community.wantsCommunity,true); assert.equal(community.shouldFetchPublic,false);
 const custom=resolveDirectionThemeScope(["australia-housing","custom"],false,"zh-ja");
 assert.equal(custom.wantsCustom,true); assert.equal(custom.shouldFetchPublic,false);
 assert.equal(applyMembershipStudyScope(community,free2).wantsCommunity,false);
 assert.equal(applyMembershipStudyScope(custom,free2).wantsCustom,true);
});


test("free members may study the Australian rental topic once it is visible", () => {
 const scope=applyMembershipStudyScope(resolveDirectionThemeScope(["australia-housing"],false,"zh-en"),free2);
 assert.equal(scope.shouldFetchPublic,true);assert.deepEqual(scope.publicCategories,["australia-housing"]);
 assert.equal(canStudyCard(free2,{source:"public",category:"australia-housing",wordId:"rental-bond"}),true);
});

// ---- 自製圖鑑 for non-members (2026-12-25) ----
// Released apps narrow the saved pick to studyableCategories and fall back to
// every free theme only when nothing is left (StudyCategoryDefaults.effective on
// iOS, StudyThemes.effective on Android). Naming "custom" to an account whose
// other picks are all locked would leave it with 自製圖鑑 alone.
const narrowed = (saved: string[]) => {
  const allowed = studyableCategories(free2, saved) ?? [];
  const kept = saved.filter((c) => allowed.includes(c));
  return kept.length > 0 ? kept : [...allowed];
};

test("自製圖鑑 is offered beside a free theme, alone, or with no pick", () => {
  assert.deepEqual(narrowed(["campus", "custom", "community"]), ["campus", "custom"]);
  assert.deepEqual(narrowed(["restaurant", "convenience-store", "custom"]), ["convenience-store", "custom"]);
  assert.deepEqual(narrowed(["custom", "community"]), ["custom"]);
  assert.ok(narrowed([]).includes("custom"));
});

test("a pick of locked themes plus 自製圖鑑 keeps the free-theme fallback and still teaches the cards", () => {
  const saved = ["kitchen", "bathroom", "living-room", "custom", "community"];
  assert.deepEqual([...narrowed(saved)].sort(), FREE);
  const sent = resolveQueueThemeScope(narrowed(saved), false);
  assert.equal(sent.wantsCustom, false);
  const s = applyMembershipStudyScope(sent, free2, saved);
  assert.equal(s.wantsCustom, true);
  assert.deepEqual([...s.publicCategories].sort(), FREE);
});

test("自製圖鑑 is not added for someone who unticked it, for members, or outside the region", () => {
  const sent = resolveQueueThemeScope(["fruits"], false);
  assert.equal(applyMembershipStudyScope(sent, free2, ["fruits"]).wantsCustom, false);
  assert.equal(applyMembershipStudyScope(sent, free2, ["kitchen"]).wantsCustom, false);
  assert.equal(applyMembershipStudyScope(sent, free2, ["fruits", "custom"]).wantsCustom, false);
  assert.equal(applyMembershipStudyScope(sent, life2, ["kitchen", "custom"]).wantsCustom, false);
  const filtered = resolveDirectionThemeScope(["australia-housing"], false, "zh-ja");
  assert.equal(applyMembershipStudyScope(filtered, free2, ["kitchen", "custom"]).wantsCustom, false);
});

test("both study routes pass the saved pick, and cards over the slot cap stay out", () => {
  for (const p of ["queue", "stats"]) {
    assert.match(route(p), /access,\s*settings\.studyCategories\)/);
    assert.match(route(p), /getLockedAtlasItemIds\(userId\)/);
  }
  assert.match(route("answer"), /gated: "item_locked"/);
});
