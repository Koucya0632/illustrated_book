import type { TransactionSql } from "postgres";
import { createHash } from "node:crypto";
import { attachChoiceExclusions, type CandidateMeta, type RelationEdge } from "./distractors";
import { readMembershipAccessInTransaction } from "./atlas/entitlement";
import { canStudyCard, type StudyAccess } from "./study-membership";
import type { ScopedDueScope } from "./scoped-study-due";
import { australianVariant } from "./australian-word-variants";

/** Produced by the trusted reviewed catalogue inside this transaction, not by
 * a request. Its completeness must be validated by that catalogue provider. */
export type ScopedChoiceEntry = { wordId: string; category: string; reviewedHeadword: string };

/** Builds the choice source from live scoped entries and current DB terms,
 * aliases and relations on the supplied transaction. It never uses the legacy
 * direction-to-destination mapping, shared cache, or reserve words. An exact
 * published Australian English override is selected only in that explicit scope. */
export async function readScopedChoiceCatalogInTransaction(
  tx: TransactionSql, subject: string, scope: ScopedDueScope, entries: readonly ScopedChoiceEntry[],
): Promise<{ pool: CandidateMeta[]; relations: RelationEdge[]; sha256: string }> {
  const setting = await tx`SELECT revision::text AS revision FROM user_atlas_scope_settings
    WHERE user_id=${subject}::uuid AND destination=${scope.destination} AND learning_direction=${scope.learning}`;
  if (setting.length !== 1 || setting[0].revision !== scope.revision) throw new Error("scoped choices unavailable");
  const access = await readMembershipAccessInTransaction(tx, subject);
  return buildScopedChoicePoolInTransaction(tx, scope, entries, access);
}

/** Shared derivation for authenticated reads and the operator's release check.
 * The runtime caller verifies the account revision before reaching this helper. */
export async function buildScopedChoicePoolInTransaction(
  tx: TransactionSql, scope: Omit<ScopedDueScope, "revision">,
  entries: readonly ScopedChoiceEntry[], access: StudyAccess,
) {
  if (!entries.length || entries.length > 10000 || new Set(entries.map(e => e.wordId)).size !== entries.length ||
      entries.some(e => !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(e.wordId) || !e.category || !e.reviewedHeadword.trim())) throw new Error("scoped choices unavailable");
  const language = scope.learning === "zh-ja" ? "ja" : "en";
  const ids = entries.map(e => e.wordId);
  const rows = await tx`SELECT w.id,w.category,w.part_of_speech,w.cefr_level,w.also_known_as,
      wt.term,COALESCE(wt.pronunciation,wt.reading,w.pronunciation,'') AS pronunciation,
      COALESCE(zh.definition,'') AS gloss
    FROM words w JOIN word_terms wt ON wt.word_id=w.id AND wt.language=${language}
    LEFT JOIN LATERAL (SELECT definition FROM word_definitions WHERE word_id=w.id AND language='zh'
      ORDER BY sort_order LIMIT 1) zh ON true
    WHERE w.id=ANY(${ids}) AND w.status='published' AND w.deleted_at IS NULL ORDER BY w.id`;
  if (rows.length !== entries.length) throw new Error("scoped choices unavailable");
  const reviewed = new Map(entries.map(e => [e.wordId,e]));
  const seen = new Set<string>();
  const pool: CandidateMeta[] = [];
  for (const row of rows) {
    const entry = reviewed.get(row.id);
    const variant = scope.destination==="australia" && scope.learning==="zh-en"
      ? australianVariant(row.id,scope.learning) : undefined;
    const sharedHeadword = variant?.headword ?? row.term;
    const usesAustralianLicence = scope.destination === "australia" && language === "en" &&
      row.id === "drivers-license" && sharedHeadword === "driver's license" &&
      entry?.reviewedHeadword === "driver licence";
    const headword = usesAustralianLicence ? "driver licence" : sharedHeadword;
    if (!entry || seen.has(row.id) || row.category !== entry.category || headword !== entry.reviewedHeadword ||
        !canStudyCard(access,{source:"public",category:row.category,wordId:row.id})) throw new Error("scoped choices unavailable");
    seen.add(row.id);
    const aliases:string[] = language==="en" ? row.also_known_as ?? [] : [];
    const exclusions = [...new Set(headword === row.term ? aliases : [...aliases,row.term])].filter(alias=>alias!==headword);
    pool.push({cardId:row.id,wordId:row.id,word:headword,back:headword,category:row.category,
      pos:row.part_of_speech ?? "",cefr:row.cefr_level ?? null,pronunciation:variant?.pronunciation ?? row.pronunciation,
      gloss:variant?.gloss["zh-Hant"] ?? row.gloss,language,exclusions});
  }
  const relations = await tx`SELECT source_word_id AS source,target_word_id AS target,relation_type AS type
    FROM word_relations WHERE source_word_id=ANY(${ids}) AND target_word_id=ANY(${ids})
      AND relation_type IN ('confusing','synonym','see-also') ORDER BY source_word_id,target_word_id,relation_type` as unknown as RelationEdge[];
  const boundedPool = attachChoiceExclusions(pool, relations);
  const sha256 = createHash("sha256").update(JSON.stringify({pool:boundedPool,relations})).digest("hex");
  return {pool:boundedPool,relations,sha256};
}
