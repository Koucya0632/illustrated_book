import type { Sql } from "postgres";
import type { LearningDirection, UiLang } from "./settings";
import { readMembershipAccessInTransaction } from "./atlas/entitlement";
import { canStudyCard } from "./study-membership";

/** Internal queue input, never a user-provided access decision. The caller must
 * authenticate the subject and derive hashes and entitlement inside the
 * transaction supplied to the snapshot callback. */
export type ReviewedCueInput = {
  subjectId: string;
  scopeRevision: string;
  destination: "japan" | "australia";
  learning: LearningDirection;
  ui: UiLang;
  wordId: string;
  candidateSha256: string;
  answerSetSha256: string;
  choicePoolSha256: string;
};

/** Does not grant access or approve content. A caller must validate the
 * candidate and review pool separately before including the cue in a queue. */
async function readReviewedPracticeCueInTransaction(tx: Sql, input: ReviewedCueInput): Promise<{ revision: string; cue: string }> {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const hash = /^[0-9a-f]{64}$/;
  if (!uuid.test(input.subjectId) || !uuid.test(input.scopeRevision) ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.wordId) ||
      !["japan", "australia"].includes(input.destination) ||
      !["zh-en", "zh-ja"].includes(input.learning) ||
      !["zh-Hant", "zh-Hans", "en", "ja"].includes(input.ui) ||
      ![input.candidateSha256, input.answerSetSha256, input.choicePoolSha256].every(value => hash.test(value))) {
    throw new Error("reviewed cue unavailable");
  }
  const rows = await tx`SELECT c.revision::text AS revision, c.cue
    FROM user_atlas_scope_settings s
    JOIN atlas_reviewed_practice_cues c ON c.destination = s.destination
      AND c.learning_direction = s.learning_direction
    WHERE s.user_id = ${input.subjectId}::uuid AND s.revision = ${input.scopeRevision}::uuid
      AND s.destination = ${input.destination} AND s.learning_direction = ${input.learning}
      AND c.word_id = ${input.wordId} AND c.ui_language = ${input.ui}
      AND c.candidate_sha256 = ${input.candidateSha256}
      AND c.answer_set_sha256 = ${input.answerSetSha256}
      AND c.choice_pool_sha256 = ${input.choicePoolSha256}
      AND c.revoked_at IS NULL`;
  if (rows.length !== 1 || typeof rows[0].cue !== "string" || !rows[0].cue.trim()) {
    throw new Error("reviewed cue unavailable");
  }
  return { revision: rows[0].revision, cue: rows[0].cue };
}

/** Own the transaction lifecycle: session default settings alone are not proof
 * of a transaction. prepare runs on the same checked-out connection and must
 * derive source hashes, scope revision, and entitlement from this snapshot.
 * It must not expose tx or perform external writes. The input must never be
 * constructed from client-asserted hashes or access claims. */
export async function withReviewedPracticeCueSnapshot<T>(
  sql: Sql,
  authenticatedSubject: string,
  prepare: (transaction: Sql) => Promise<{ input: ReviewedCueInput; value: T }>,
): Promise<{ value: T; reviewedCue: { revision: string; cue: string } }> {
  const result = await withReviewedPracticeCuesSnapshot(sql, authenticatedSubject, async tx => {
    const { input, value } = await prepare(tx);
    return { inputs: [input], value };
  });
  return { value: result.value, reviewedCue: result.reviewedCues[0] };
}

/** Batch variant: one scope revision, membership snapshot and transaction for
 * the entire queue. A missing or unauthorized item rejects the whole batch. */
export async function withReviewedPracticeCuesSnapshot<T>(
  sql: Sql,
  authenticatedSubject: string,
  prepare: (transaction: Sql) => Promise<{ inputs: readonly ReviewedCueInput[]; value: T }>,
): Promise<{ value: T; reviewedCues: { revision: string; cue: string }[] }> {
  return sql.begin(async transaction => {
    await transaction`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
    const tx = transaction as unknown as Sql;
    const access = await readMembershipAccessInTransaction(transaction, authenticatedSubject);
    const { inputs, value } = await prepare(tx);
    if (!Array.isArray(inputs) || inputs.length > 100 ||
        inputs.some(input => input.subjectId !== authenticatedSubject || input.scopeRevision !== inputs[0].scopeRevision ||
          input.destination !== inputs[0].destination || input.learning !== inputs[0].learning || input.ui !== inputs[0].ui) ||
        new Set(inputs.map(input => input.wordId)).size !== inputs.length) throw new Error("reviewed cue unavailable");
    if (!inputs.length) return {value,reviewedCues:[]};
    const ids = inputs.map(input => input.wordId);
    const words = await transaction`SELECT id,category FROM words WHERE id = ANY(${ids})
      AND status='published' AND deleted_at IS NULL`;
    if (words.length !== inputs.length || words.some(word => typeof word.category !== "string" ||
        !canStudyCard(access, { source: "public", category: word.category, wordId: word.id }))) {
      throw new Error("reviewed cue unavailable");
    }
    const reviewedCues = [];
    for (const input of inputs) reviewedCues.push(await readReviewedPracticeCueInTransaction(tx, input));
    return { value, reviewedCues };
  });
}
