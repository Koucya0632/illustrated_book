// Release admission is controlled by the catalogue code checkout. A prepare
// workspace, plan digest, or CLI flag cannot register a release.
import fs from "node:fs";
import path from "node:path";
import { isHeldCatalogueScope } from "../release-hold";
import { findRelease, releaseWordIds } from "../releases";
import type { ReleaseEntry } from "../series";
import { publishDescriptor } from "./descriptor";
import { digest, sha256, verifyPreparedPlan, type PublishPlan } from "./plan";
import { CHUBU01 } from "../../storage/chubu01-media";
import { loadChubu01Publication } from "./chubu01-publication";
import { isJapanTravelRelease, JAPAN_TRAVEL_WORD_IDS } from "../japan-releases";
import { loadJapanPublication } from "./japan-publication";

const CODE_ROOT = path.resolve(__dirname, "../../..");

function refuse(reason: string): never {
  throw new Error(`publisher hard hold: ${reason}`);
}

function releaseEntries(file: string): ReleaseEntry[] {
  return JSON.parse(fs.readFileSync(path.join(CODE_ROOT, file), "utf8")).entries;
}

const exampleIdentity = ({ en, ja, zh, cefrLevel }: ReleaseEntry["examples"][number]) => ({ en, ja, zh, cefrLevel });

function assertExamples(plan: PublishPlan, trusted: ReleaseEntry[]) {
  const expected = new Map(trusted.map(({ id, examples }) => [id, digest(examples.map(exampleIdentity))]));
  for (const { word, examples } of plan.entries) {
    if (!Array.isArray(examples) || examples.some((example: unknown) => !example) ||
        digest(examples.map(exampleIdentity)) !== expected.get(word.id)) {
      refuse("example text differs from the catalogue source");
    }
  }
}

function assertIdentities(
  plan: PublishPlan,
  trusted: ReleaseEntry[],
  identity: (word: ReleaseEntry) => unknown,
) {
  if (!Array.isArray(plan.entries) || plan.entries.length === 0 || plan.entries.length !== trusted.length) {
    refuse("release entry coverage differs from the catalogue source");
  }
  const remaining = new Map(trusted.map((word) => [word.id, digest(identity(word))]));
  for (const entry of plan.entries) {
    const word = entry?.word;
    if (typeof word?.id !== "string" || JAPAN_TRAVEL_WORD_IDS.has(word.id) || remaining.get(word.id) !== digest(identity(word))) {
      refuse("word identity differs from the catalogue source");
    }
    remaining.delete(word.id);
  }
  if (remaining.size !== 0) refuse("release entries are incomplete");
}

function assertSharedPublication(plan: PublishPlan, expectedRelease?: string) {
  if (typeof plan.release !== "string" || typeof plan.series !== "string" ||
      (expectedRelease !== undefined && expectedRelease !== plan.release) ||
      isHeldCatalogueScope(plan.release) || isHeldCatalogueScope(plan.series) ||
      plan.immutableNamespace !== undefined || plan.mode !== undefined || plan.category?.id !== plan.series) {
    refuse("release or category is outside the shared publisher's approved scope");
  }
  const descriptor = (() => {
    try {
      return publishDescriptor(plan.release);
    } catch {
      refuse("release is not approved in the shared publisher registry");
    }
  })();
  if (descriptor.series !== plan.series) refuse("category differs from the registered release");
  const file = descriptor.files.candidates;
  const candidate = fs.readFileSync(path.join(CODE_ROOT, file));
  if (plan.sources?.candidates?.file !== file || plan.sources.candidates.sha256 !== sha256(candidate)) {
    refuse("candidate pin differs from the catalogue source");
  }
  const source = JSON.parse(candidate.toString("utf8"));
  if (source.category?.id !== plan.series) refuse("catalogue source category differs from the release");
  assertIdentities(plan, source.entries, (word) => word);
  for (const [name, file] of Object.entries(descriptor.files)) {
    if (plan.sources[name]?.file !== file) refuse(`unexpected source path for ${name}`);
  }
  assertExamples(plan, source.entries);
  return descriptor;
}

const verifiedPlans = new WeakSet<object>();

function freezeJson(value: unknown) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
}

export function loadSharedPlan(planFile: string, root: string, expectedRelease?: string) {
  if (expectedRelease === CHUBU01 || (expectedRelease && isJapanTravelRelease(expectedRelease))) {
    const admission = expectedRelease === CHUBU01 ? loadChubu01Publication(planFile, root, CODE_ROOT)
      : loadJapanPublication(planFile, root, CODE_ROOT, expectedRelease);
    freezeJson(admission.plan);
    verifiedPlans.add(admission.plan);
    return admission;
  }
  const bytes = fs.readFileSync(planFile);
  const plan: PublishPlan = JSON.parse(bytes.toString("utf8"));
  const descriptor = assertSharedPublication(plan, expectedRelease);
  const { planSha256 } = verifyPreparedPlan(plan, bytes, root);
  freezeJson(plan);
  verifiedPlans.add(plan);
  return { plan, planSha256, journalDirectory: path.join(root, descriptor.prepDirectory) };
}

export function assertVerifiedSharedPlan(plan: PublishPlan) {
  if (!verifiedPlans.has(plan)) refuse("database operation requires a verified shared publish plan");
}

const SPLIT_RELEASES: Readonly<Record<string, string>> = {
  "alcoholic-drinks-2026-09": "ab",
  "convenience-store-2026-09": "ab",
  "professions-2026-09": "abcde",
};

function legacyCandidates(releaseId: string, series: string) {
  const split = SPLIT_RELEASES[releaseId];
  if (split) {
    return [...split].flatMap((batch) => releaseEntries(`data/${series}-series-2026-09-batch-${batch}.json`));
  }
  const period = releaseId.slice(-7);
  const stem = series === releaseId || series === "anime-fan-merch-expansion"
    ? releaseId : `${series}-series-${period}`;
  return releaseEntries(`data/${stem}.json`);
}

/** Frozen scripts pass their own release identifier, independently of argv and plan JSON. */
export function assertLegacyPublication(plan: PublishPlan, releaseId: string, series: string) {
  const release = findRelease(releaseId);
  if (plan.series !== series || plan.immutableNamespace !== undefined ||
      isHeldCatalogueScope(series) || release.kind === "published" ||
      (release.kind === "guarded" && release.publisher === "shared")) {
    refuse("plan is outside the frozen publisher's registered scope");
  }
  if (release.kind === "guarded" && plan.category?.id !== release.category) {
    refuse("category differs from the frozen release");
  }
  const entries = legacyCandidates(releaseId, series);
  const ids = new Set(releaseWordIds(releaseId));
  if (entries.length !== ids.size || entries.some(({ id }) => !ids.has(id))) {
    refuse("frozen release registry differs from source entries");
  }
  // Historic prepare scripts differ in projected metadata. Compare the
  // original identity fields common to every frozen publisher.
  assertIdentities(plan, entries, ({ id, category, word, ja, chinese }) => ({ id, category, word, ja, chinese }));
  assertExamples(plan, entries);

  const updateId = releaseId === "convenience-store-2026-09" ? "convenience-store"
    : releaseId === "alcoholic-drinks-2026-09" ? "sake" : null;
  if (updateId) {
    const insertIds = plan.releaseShape?.insertWordIds;
    if (!Array.isArray(insertIds) ||
        digest([...insertIds].sort()) !== digest([...ids].filter((id) => id !== updateId).sort()) ||
        digest(plan.releaseShape.updateWordIds) !== digest([updateId])) {
      refuse("insert and update targets differ from the frozen release");
    }
  }
}
