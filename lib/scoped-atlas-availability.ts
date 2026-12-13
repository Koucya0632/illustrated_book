import type { Sql, TransactionSql } from "postgres";
import { hasScopedAnswerSigningKey } from "./scoped-answer-token";
import { requireScopedSrsGeneration } from "./scoped-srs-generation";
import { scopedSessionActive } from "./scoped-session-db";

export function configuredScopedAtlasReview(env: NodeJS.ProcessEnv = process.env) {
  const review = env.ATLAS_SCOPED_RELEASE_REVIEW_SHA256;
  return env.ATLAS_SCOPE_SETTINGS_ENABLED === "1" && review && /^[a-f0-9]{64}$/.test(review) &&
    hasScopedAnswerSigningKey(env.ATLAS_SCOPED_ANSWER_SIGNING_KEY ?? "") ? review : null;
}

export function scopedAtlasEnabled() {
  return configuredScopedAtlasReview() !== null;
}

const destinations = new Map([["australia",139],["japan",108]]);
const expected = new Set([...destinations.keys()].flatMap(destination =>
  ["zh-en","zh-ja"].flatMap(learning => ["zh-Hant","zh-Hans","en","ja"].map(ui => `${destination}/${learning}/${ui}`)),
));

/** A live check of the exact, operator-selected release revision family.
 * Publication verifies media, manifest bytes and choice pools before writing
 * these rows. Requests still revalidate the current account and content. */
async function publicationAvailable(tx: TransactionSql, artifact: string) {
  await requireScopedSrsGeneration(tx);
  const [storage] = await tx`SELECT to_regclass('user_atlas_scope_settings') IS NOT NULL AS settings,
    to_regclass('atlas_scoped_answer_receipts') IS NOT NULL AS receipts,
    to_regclass('atlas_scoped_answer_recoveries') IS NOT NULL AS recoveries,
    to_regclass('credit_accounts') IS NOT NULL AS accounts,
    to_regclass('credit_user_policies') IS NOT NULL AS policies`;
  if (!storage.settings || !storage.receipts || !storage.recoveries || !storage.accounts || !storage.policies) return false;
  const rows = await tx`SELECT r.destination,r.learning_direction,r.ui_language,
    jsonb_array_length(r.manifest->'entries') AS entries,
    jsonb_array_length(r.manifest->'reviewedWordIds') AS reviewed_words,
    (SELECT count(DISTINCT w.id)::int
      FROM jsonb_array_elements_text(r.manifest->'reviewedWordIds') requested(id)
      JOIN words w ON w.id=requested.id AND w.status='published' AND w.deleted_at IS NULL
      WHERE EXISTS (
        SELECT 1 FROM atlas_reviewed_practice_cues c
        WHERE c.word_id=w.id AND c.destination=r.destination AND c.learning_direction=r.learning_direction
          AND c.ui_language=r.ui_language AND c.review_artifact_sha256=r.review_artifact_sha256 AND c.revoked_at IS NULL
      )) AS supported_words
    FROM atlas_scoped_queue_releases r
    WHERE r.revoked_at IS NULL AND r.review_artifact_sha256=${artifact}`;
  if (rows.length!==expected.size) return false;
  const missing = new Set(expected);
  return rows.every(row => {
    const count = destinations.get(row.destination);
    return missing.delete(`${row.destination}/${row.learning_direction}/${row.ui_language}`) &&
      row.entries===count && row.reviewed_words===count && row.supported_words===count;
  });
}

export async function scopedAtlasAvailableForSession(
  sql: Sql, subject: string, sessionId: string, artifact: string,
) {
  return sql.begin(async tx => {
    await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
    return await scopedSessionActive(tx,subject,sessionId) && await publicationAvailable(tx,artifact);
  });
}
