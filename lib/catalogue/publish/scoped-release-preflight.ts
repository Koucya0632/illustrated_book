import type { Sql, TransactionSql } from "postgres";
import { explicitPolicyDigest, validateExplicitPolicy, type ExplicitPolicyScope } from "../../explicit-atlas-policy";
import { projectReviewedAtlasWord, type ReviewedAtlasCandidate, type ReviewedAtlasRegistry } from "../../reviewed-atlas-projector";
import type { Word } from "../../../types";

export type ScopedReleaseEntry = {
  base: Word;
  candidate: ReviewedAtlasCandidate;
  mainline: boolean;
  practiceMode: "text" | "image";
  cue?: string;
};
export type ScopedReleaseManifest = {
  entries: ScopedReleaseEntry[];
  reviewedWordIds: string[];
  mentionCatalogue: ReviewedAtlasRegistry["mentionCatalogue"];
};
export type ScopedReleaseProposal = {
  scope: ExplicitPolicyScope;
  manifest: ScopedReleaseManifest;
  manifestSha256: string;
};

/**
 * Validate the reviewed proposal without changing its hashes or writing it.
 * requiredWordIds comes from the release scope, independently of the proposal.
 * This only proves data compatibility, not review provenance or media uptime.
 */
export async function validateScopedReleaseInTransaction(
  tx: TransactionSql,
  {scope, manifest, manifestSha256}: ScopedReleaseProposal,
  requiredWordIds: readonly string[],
) {
  if (!["japan","australia"].includes(scope.destination) || !["zh-en","zh-ja"].includes(scope.learning) ||
      !["zh-Hant","zh-Hans","en","ja"].includes(scope.ui)) throw Error("Invalid release scope");
  if (!manifest || !Array.isArray(manifest.entries) || !manifest.entries.length ||
      manifest.entries.length>10000 || !Array.isArray(manifest.reviewedWordIds) || !manifest.mentionCatalogue ||
      !/^[a-f0-9]{64}$/.test(manifestSha256)) throw Error("Release manifest is incomplete");
  if (!requiredWordIds.length || new Set(requiredWordIds).size!==requiredWordIds.length) {
    throw Error("An independent, unique required word list is missing");
  }
  const [row] = await tx`SELECT ${JSON.stringify(manifest)}::text::jsonb AS manifest`;
  const canonical = row.manifest as ScopedReleaseManifest;
  if (explicitPolicyDigest(canonical)!==manifestSha256) throw Error("Manifest digest does not match PostgreSQL JSONB");

  const ids = canonical.entries.map(entry=>entry?.base?.id);
  if (ids.some(id=>typeof id!=="string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) ||
      new Set(ids).size!==ids.length ||
      JSON.stringify([...ids].sort())!==JSON.stringify([...canonical.reviewedWordIds].sort())) {
    throw Error("Manifest entries do not match its unique reviewed word list");
  }
  const available = new Set(ids);
  const missed = requiredWordIds.filter(id=>!available.has(id));
  if (missed.length) throw Error(`Required words missing: ${missed.join(", ")}`);
  const rows = await tx`SELECT id,category FROM words
    WHERE id=ANY(${ids}::text[]) AND status='published' AND deleted_at IS NULL`;
  const live = new Map(rows.map(word=>[word.id,word.category]));
  const subjectId = "scoped-release-preflight";
  const reviewPool = {...scope, subjectId, wordIds:ids, sourceSnapshotSha256:manifestSha256};
  const projected = canonical.entries.map(({base,candidate,mainline,practiceMode}) => {
    if (!live.has(base.id) || typeof base.category!=="string" || !base.category.trim() ||
        live.get(base.id)!==base.category) throw Error(`${base.id}: base catalogue entry changed or is unpublished`);
    try {
      const candidateSha256 = explicitPolicyDigest(candidate);
      const policy = {...scope,subjectId,wordId:base.id,candidateSha256,mainline,practiceMode};
      validateExplicitPolicy(policy,scope,subjectId,base.id,candidate,new Set([explicitPolicyDigest(policy)]));
      const word = projectReviewedAtlasWord(base,scope,{
        enabled:true, approvedCandidateSha256:new Set([candidateSha256]),
        mentionCatalogue:canonical.mentionCatalogue, reviewPool,
      },candidate,{subjectId,wordId:base.id,destination:scope.destination,learning:scope.learning,allowed:true});
      return {word,candidateSha256,mainline,practiceMode};
    } catch (error) {
      throw Error(`${base.id}: ${error instanceof Error ? error.message : "Projection validation failed"}`,{cause:error});
    }
  });
  return {scope, manifestSha256, validatedWordCount:ids.length, canonical, projected};
}

export async function preflightScopedRelease(
  sql: Sql,
  proposal: ScopedReleaseProposal,
  requiredWordIds: readonly string[],
) {
  return sql.begin(async tx=>{
    await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
    const {scope,manifestSha256,validatedWordCount}=await validateScopedReleaseInTransaction(tx,proposal,requiredWordIds);
    return {scope,manifestSha256,validatedWordCount};
  });
}
