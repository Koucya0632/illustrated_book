import type { TransactionSql } from "postgres";
import { explicitPolicyDigest, validateExplicitPolicy, type ExplicitPolicyEvidence } from "./explicit-atlas-policy";
import { projectReviewedAtlasWord, type ReviewedAtlasCandidate, type ReviewedAtlasRegistry, type ServerAtlasAccessDecision } from "./reviewed-atlas-projector";
import type { ScopedDueScope } from "./scoped-study-due";
import type { UiLang } from "./settings";
import type { Word } from "../types";
import { configuredScopedAtlasReview } from "./scoped-atlas-availability";

type ReleaseEntry = { base: Word; candidate: ReviewedAtlasCandidate; mainline: boolean; practiceMode: "text" | "image" };
type Manifest = { entries: ReleaseEntry[]; mentionCatalogue: ReviewedAtlasRegistry["mentionCatalogue"]; reviewedWordIds: string[] };

/** Loads one immutable server-owned reviewed release for public-word browsing in the caller's snapshot.
 * A DB hash binds a release, not reviewer identity or asset rights. The
 * publishing process must independently review manifest completeness. */
export async function readScopedBrowseEvidenceInTransaction(tx: TransactionSql, subject: string, scope: ScopedDueScope & {ui: UiLang},
  confirmedLearning = scope.learning) {
  const setting = await tx`SELECT revision::text AS revision FROM user_atlas_scope_settings
    WHERE user_id=${subject}::uuid AND destination=${scope.destination} AND learning_direction=${confirmedLearning}`;
  if (setting.length !== 1 || setting[0].revision !== scope.revision) throw new Error("scoped release unavailable");
  const rows = await tx`SELECT revision::text AS revision,manifest,manifest_sha256,review_artifact_sha256 FROM atlas_scoped_queue_releases
    WHERE destination=${scope.destination} AND learning_direction=${scope.learning} AND ui_language=${scope.ui} AND revoked_at IS NULL`;
  const configuredReview = configuredScopedAtlasReview();
  if (rows.length !== 1 || !rows[0].manifest || explicitPolicyDigest(rows[0].manifest) !== rows[0].manifest_sha256 ||
      (configuredReview && rows[0].review_artifact_sha256!==configuredReview)) throw new Error("scoped release unavailable");
  const manifest = rows[0].manifest as Manifest;
  if (!Array.isArray(manifest.entries) || !manifest.entries.length || manifest.entries.length > 10000 ||
      !Array.isArray(manifest.reviewedWordIds) || !manifest.mentionCatalogue ||
      manifest.entries.some(e => !e?.base?.id || !e.candidate || typeof e.mainline !== "boolean" || !["text","image"].includes(e.practiceMode))) throw new Error("scoped release unavailable");
  const ids = manifest.entries.map(e => e.base.id);
  if (new Set(ids).size !== ids.length || new Set(manifest.reviewedWordIds).size !== ids.length ||
      JSON.stringify([...ids].sort()) !== JSON.stringify([...manifest.reviewedWordIds].sort())) throw new Error("scoped release unavailable");
  const words = await tx`SELECT id,category FROM words WHERE id=ANY(${ids}) AND status='published' AND deleted_at IS NULL`;
  const live = new Map(words.map(word => [word.id, word.category]));
  if (words.length !== ids.length || manifest.entries.some(entry => live.get(entry.base.id) !== entry.base.category)) throw new Error("scoped release unavailable");
  // Published official words are browseable for all authenticated tiers.
  // Study eligibility is enforced separately by the study routes.
  const eligible = manifest.entries;
  const poolIds = eligible.map(entry => entry.base.id);
  const approvedPolicySha256 = new Set<string>();
  const entries = eligible.map(entry => {
    const candidateSha256 = explicitPolicyDigest(entry.candidate);
    const policy: ExplicitPolicyEvidence = {wordId:entry.base.id,subjectId:subject,destination:scope.destination,learning:scope.learning,ui:scope.ui,candidateSha256,mainline:entry.mainline,practiceMode:entry.practiceMode};
    approvedPolicySha256.add(explicitPolicyDigest(policy));
    const registry: ReviewedAtlasRegistry = {enabled:true,approvedCandidateSha256:new Set([candidateSha256]),mentionCatalogue:manifest.mentionCatalogue,
      reviewPool:{subjectId:subject,destination:scope.destination,learning:scope.learning,wordIds:poolIds,sourceSnapshotSha256:rows[0].manifest_sha256}};
    const access: ServerAtlasAccessDecision = {subjectId:subject,wordId:entry.base.id,destination:scope.destination,learning:scope.learning,allowed:true};
    return { ...entry, candidateSha256, registry, policy, access };
  });
  return {revision:rows[0].revision as string, entries, approvedPolicySha256};
}

export async function readScopedBrowseReleaseInTransaction(tx: TransactionSql, subject: string, scope: ScopedDueScope & {ui: UiLang}) {
  const release = await readScopedBrowseEvidenceInTransaction(tx, subject, scope);
  const entries = release.entries.map(({base, candidate, registry, access, policy, candidateSha256, mainline, practiceMode}) => {
    validateExplicitPolicy(policy, scope, subject, base.id, candidate, release.approvedPolicySha256);
    return {word:projectReviewedAtlasWord(base, scope, registry, candidate, access), candidateSha256, mainline, practiceMode};
  });
  return {revision:release.revision, entries};
}
