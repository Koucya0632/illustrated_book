import { randomUUID } from "node:crypto";
import type { Sql, TransactionSql } from "postgres";
import { candidateWord } from "../../distractors";
import { explicitPolicyDigest, type ExplicitPolicyScope } from "../../explicit-atlas-policy";
import { buildScopedChoicePoolInTransaction } from "../../scoped-study-choice-catalog";
import { cueContainsAnswer } from "../../scoped-cue-text";
import { localChoiceCandidate, prepareChoiceCandidates } from "../../study-choices";
import { canStudyCard, type StudyAccess } from "../../study-membership";
import { validateScopedReleaseInTransaction, type ScopedReleaseProposal } from "./scoped-release-preflight";

const scopes = new Set(["australia", "japan"].flatMap(destination =>
  ["zh-en", "zh-ja"].flatMap(learning => ["zh-Hant", "zh-Hans", "en", "ja"].map(ui => `${destination}/${learning}/${ui}`)),
));
const hash = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const scopeKey = ({destination, learning, ui}: ExplicitPolicyScope) => `${destination}/${learning}/${ui}`;

export type ScopedReleaseBatch = {
  releases: (ScopedReleaseProposal & {revision: string; replacesRevision: string | null})[];
  review: {artifactSha256: string; reviewer: string; reviewedAt: string};
};
type Inventory = ReadonlyMap<ExplicitPolicyScope["destination"], readonly string[]>;
type CueBinding = {
  word_id: string;
  destination: string;
  learning_direction: string;
  ui_language: string;
  candidate_sha256: string;
  answer_set_sha256: string;
  choice_pool_sha256: string;
  cue: string;
};
type ActiveCue = CueBinding & {revision: string; review_artifact_sha256: string; reviewed_by: string};

const cueKey = (cue: CueBinding) => JSON.stringify([
  cue.word_id, cue.candidate_sha256, cue.answer_set_sha256, cue.choice_pool_sha256,
]);

/** The same two official study pools cover all effective membership policies:
 * v2 Free applies the study gate, while other tiers and policy v1 get the full pool. */
const accessModes: StudyAccess[] = [{tier: "free", policy: "v2"}, {tier: "pro", policy: "v2"}];

function validateBatch(batch: ScopedReleaseBatch, inventory: Inventory) {
  const review = batch.review;
  if (!review || !hash.test(review.artifactSha256) || typeof review.reviewer !== "string" ||
      !review.reviewer.trim() || review.reviewer.length > 200 ||
      !Number.isFinite(Date.parse(review.reviewedAt))) throw Error("Release review metadata is missing");
  const missing = new Set(scopes);
  const revisions = new Set<string>();
  if (!Array.isArray(batch.releases)) throw Error("Release batches are missing");
  for (const release of batch.releases) {
    if (!missing.delete(scopeKey(release.scope)) || !uuid.test(release.revision) || revisions.has(release.revision) ||
        (release.replacesRevision !== null && (!uuid.test(release.replacesRevision) || release.replacesRevision === release.revision))) {
      throw Error("Release scope or revision is invalid");
    }
    revisions.add(release.revision);
  }
  if (missing.size || inventory.size !== 2 || inventory.get("australia")?.length !== 139 || inventory.get("japan")?.length !== 108) {
    throw Error("The complete P0 release matrix and independent inventory are required");
  }
}

async function prepareScope(tx: TransactionSql, batch: ScopedReleaseBatch, release: ScopedReleaseBatch["releases"][number],
  required: readonly string[]) {
  const {scope, canonical, projected, validatedWordCount} =
    await validateScopedReleaseInTransaction(tx, release, required);
  if (validatedWordCount !== required.length) throw Error(`${scopeKey(scope)} has extra words`);
  const entries = new Map(canonical.entries.map(entry => [entry.base.id, entry]));
  const cueBindings = new Map<string, CueBinding>();
  for (const access of accessModes) {
    const eligible = projected.filter(({word}) => canStudyCard(access, {source: "public", category: word.category, wordId: word.id}));
    const {pool, sha256} = await buildScopedChoicePoolInTransaction(tx, scope,
      eligible.map(({word}) => ({wordId: word.id, category: word.category, reviewedHeadword: word.word})), access);
    const byId = new Map(pool.map(word => [word.wordId, word]));
    for (const {word, candidateSha256, practiceMode} of eligible) {
      const cue = entries.get(word.id)?.cue;
      const answer = byId.get(word.id)!;
      const aliases = answer.exclusions ?? [];
      if (typeof cue !== "string" || cue.length > 1000 || !/[\p{L}\p{N}]/u.test(cue) ||
          cueContainsAnswer(cue, [word.word, ...(word.alsoKnownAs ?? []), ...aliases])) {
        throw Error(`${scopeKey(scope)}/${word.id} has an invalid reviewed cue for ${access.tier}`);
      }
      const target = {...candidateWord(answer), gloss: practiceMode === "text" ? cue : word.chinese};
      const choices = prepareChoiceCandidates(target, pool.filter(other => other.wordId !== word.id)
        .map(other => ({...localChoiceCandidate(target, candidateWord(other)), tier: 1})));
      if (choices.length < 3) throw Error(`${scopeKey(scope)}/${word.id} has fewer than three reviewed distractors`);
      const binding = {
        word_id: word.id, destination: scope.destination, learning_direction: scope.learning, ui_language: scope.ui,
        candidate_sha256: candidateSha256, answer_set_sha256: explicitPolicyDigest({label: answer.back, aliases}),
        choice_pool_sha256: sha256, cue,
      };
      cueBindings.set(cueKey(binding), binding);
    }
  }
  const [active] = await tx`SELECT revision::text AS revision, manifest, manifest_sha256, review_artifact_sha256, reviewed_by
    FROM atlas_scoped_queue_releases WHERE destination=${scope.destination} AND learning_direction=${scope.learning}
    AND ui_language=${scope.ui} AND revoked_at IS NULL`;
  const alreadyPublished = active?.revision === release.revision;
  if (alreadyPublished) {
    if (active.manifest_sha256 !== release.manifestSha256 || explicitPolicyDigest(active.manifest) !== release.manifestSha256 ||
        active.review_artifact_sha256 !== batch.review.artifactSha256 || active.reviewed_by !== batch.review.reviewer) {
      throw Error(`${scopeKey(scope)} revision is already in use with different data`);
    }
  } else if ((active?.revision ?? null) !== release.replacesRevision) {
    throw Error(`${scopeKey(scope)} active revision changed`);
  }
  const existing = await tx<ActiveCue[]>`SELECT revision::text AS revision, word_id, destination, learning_direction, ui_language,
    candidate_sha256, answer_set_sha256, choice_pool_sha256, cue, review_artifact_sha256, reviewed_by
    FROM atlas_reviewed_practice_cues WHERE destination=${scope.destination} AND learning_direction=${scope.learning}
    AND ui_language=${scope.ui} AND revoked_at IS NULL`;
  const activeBindings = new Map(existing.map(cue => [cueKey(cue), cue]));
  const next = [];
  const replacedCues = [];
  for (const [key, binding] of cueBindings) {
    const prior = activeBindings.get(key);
    if (prior?.cue === binding.cue && prior.review_artifact_sha256 === batch.review.artifactSha256 &&
        prior.reviewed_by === batch.review.reviewer) continue;
    if (alreadyPublished) throw Error(`${scopeKey(scope)} existing release lacks its reviewed cue binding`);
    if (prior) replacedCues.push(prior.revision);
    next.push({...binding, revision: randomUUID(), review_artifact_sha256: batch.review.artifactSha256,
      reviewed_by: batch.review.reviewer, reviewed_at: batch.review.reviewedAt});
  }
  return {scope, canonical, alreadyPublished, validatedWordCount, cueCount: cueBindings.size, replacedCues, next};
}

/** Atomically installs the scope releases and their matching cue versions.
 * The caller supplies externally reviewed proposals and verifies media before apply. */
export async function publishScopedReleaseBatch(sql: Sql, batch: ScopedReleaseBatch, inventory: Inventory, mode: "check" | "apply") {
  validateBatch(batch, inventory);
  return sql.begin(async tx => {
    if (mode === "check") {
      await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
    } else {
      await tx`LOCK TABLE words, word_terms, word_definitions, word_relations IN SHARE MODE NOWAIT`;
      await tx`LOCK TABLE atlas_scoped_queue_releases, atlas_reviewed_practice_cues IN SHARE ROW EXCLUSIVE MODE NOWAIT`;
    }
    const prepared = [];
    for (const release of batch.releases) {
      const scope = await prepareScope(tx, batch, release, inventory.get(release.scope.destination)!);
      prepared.push({release, ...scope});
    }
    if (mode === "apply") {
      for (const item of prepared.filter(result => !result.alreadyPublished)) {
        const {release, scope, canonical, replacedCues, next} = item;
        if (release.replacesRevision) {
          await tx`UPDATE atlas_scoped_queue_releases SET revoked_at=GREATEST(now(),reviewed_at)
            WHERE revision=${release.replacesRevision}::uuid`;
        }
        const [stored] = await tx`INSERT INTO atlas_scoped_queue_releases(revision,destination,learning_direction,ui_language,
          manifest,manifest_sha256,review_artifact_sha256,reviewed_by,reviewed_at)
          VALUES (${release.revision}::uuid,${scope.destination},${scope.learning},${scope.ui},
            ${JSON.stringify(canonical)}::text::jsonb,${release.manifestSha256},${batch.review.artifactSha256},
            ${batch.review.reviewer},${batch.review.reviewedAt}::timestamptz)
          RETURNING manifest, manifest_sha256`;
        if (explicitPolicyDigest(stored.manifest) !== release.manifestSha256 || stored.manifest_sha256 !== release.manifestSha256) {
          throw Error(`${scopeKey(scope)} persisted a different manifest`);
        }
        if (replacedCues.length) await tx`UPDATE atlas_reviewed_practice_cues SET revoked_at=GREATEST(now(),reviewed_at)
          WHERE revision=ANY(${replacedCues}::uuid[])`;
        if (next.length) {
          const inserted = await tx<ActiveCue[]>`INSERT INTO atlas_reviewed_practice_cues ${tx(next)}
            RETURNING revision::text AS revision, word_id, candidate_sha256, answer_set_sha256, choice_pool_sha256, cue, review_artifact_sha256, reviewed_by`;
          const expected = new Map<string, (typeof next)[number]>(next.map(cue => [cue.revision, cue]));
          if (inserted.length !== expected.size || inserted.some(cue => {
            const prior = expected.get(cue.revision);
            return !prior || cueKey(cue) !== cueKey(prior) || cue.cue !== prior.cue ||
              cue.review_artifact_sha256 !== prior.review_artifact_sha256 || cue.reviewed_by !== prior.reviewed_by;
          })) throw Error(`${scopeKey(scope)} persisted different cue bindings`);
        }
      }
    }
    return prepared.map(({scope, release, alreadyPublished, validatedWordCount, cueCount}) =>
      ({scope, revision: release.revision, alreadyPublished, validatedWordCount, cueCount}));
  });
}
