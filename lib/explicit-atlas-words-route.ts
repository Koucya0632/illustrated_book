/** Server-owned, default-off route seam. Never derive dependencies from a request. */
import { parseExplicitAtlasScope, explicitAtlasNoStoreJson } from "./explicit-atlas-scope";
import { validateExplicitPolicy, type ExplicitPolicyEvidence } from "./explicit-atlas-policy";
import type { LearningDirection, UiLang } from "./settings";
import type { Word } from "../types";
import type { Sql, TransactionSql } from "postgres";
import { projectReviewedAtlasWord, type ReviewedAtlasCandidate, type ReviewedAtlasRegistry, type ServerAtlasAccessDecision } from "./reviewed-atlas-projector";
import { readScopedBrowseEvidenceInTransaction } from "./scoped-browse-release";
import { getSql } from "./db";
import { readAtlasBaselineCards, readAtlasBaselineDetail } from "./data";
import { scopedAtlasEnabled } from "./scoped-atlas-availability";
export type Scope = { destination: "japan" | "australia"; learning: LearningDirection; ui: UiLang };
export type ReviewedInput = { base: Word; candidate: ReviewedAtlasCandidate; registry: ReviewedAtlasRegistry;
  access: ServerAtlasAccessDecision; policy: ExplicitPolicyEvidence };
/** Implementations must authenticate and authorize in a fresh server snapshot;
 * they may return only fully reviewed projections, never raw catalogue rows. */
type Dependencies = {
  enabled: () => boolean;
  authenticatedSubject: (request: Request) => Promise<string | null>;
  read: (request: Request, scope: Scope, subject: string, wordId?: string) => Promise<{subjectId:string; entries:readonly ReviewedInput[];
    scopeRevision:string; approvedPolicySha256:ReadonlySet<string>;
    baseline?: Awaited<ReturnType<typeof readAtlasBaselineCards>>;
    baselineDetail?: Awaited<ReturnType<typeof readAtlasBaselineDetail>>}>;
};
type ReleaseInput = Awaited<ReturnType<Dependencies["read"]>>;
const uuid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
/** Provider seam: the setting and reviewed rows must be read in the same
 * read-only snapshot. The caller supplies the verified subject, never a client ID. */
export async function readScopedWordsSnapshot<T extends object>(sql: Sql, subjectId: string, scope: Scope,
  readReviewed: (tx: TransactionSql, subjectId: string, scope: Scope & {revision: string}) => Promise<T>) {
  if (!uuid(subjectId)) throw new Error("invalid subject");
  return sql.begin(async tx => {
    await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
    const rows = await tx`SELECT destination, learning_direction, revision::text AS revision FROM user_atlas_scope_settings WHERE user_id=${subjectId}::uuid`;
    if (rows.length !== 1 || rows[0].destination !== scope.destination || rows[0].learning_direction !== scope.learning || !uuid(rows[0].revision)) throw new Error("scope unavailable");
    const revision: string = rows[0].revision;
    const reviewed = await readReviewed(tx, subjectId, {...scope, revision});
    return {...reviewed, subjectId, scopeRevision: revision};
  });
}
export function createExplicitAtlasWordsRoute(deps: Dependencies) {
  return async function handle(req: Request, wordId?: string): Promise<Response | undefined> {
    const parsed = parseExplicitAtlasScope(req);
    if (parsed.kind === "legacy") return undefined;
    if (parsed.kind === "invalid") return explicitAtlasNoStoreJson({error:"invalid regional request"},400);
    // Only the configured release can serve explicit scope requests.
    if (!deps.enabled()) return explicitAtlasNoStoreJson({error:"regional projection unavailable"},503);
    try {
      const subject = await deps.authenticatedSubject(req);
      if (!subject) return explicitAtlasNoStoreJson({error:"unauthorized"},401);
      const scope={destination:parsed.destination,learning:parsed.learning,ui:parsed.lang ?? "zh-Hant"};
      const input = await deps.read(req, scope, subject, wordId);
      if (wordId !== undefined) {
        const word = scopedWordDetail(input, scope, subject, wordId);
        return word ? explicitAtlasNoStoreJson(word) : explicitAtlasNoStoreJson({error:"not found"},404);
      }
      return explicitAtlasNoStoreJson(scopedWordList(input, scope, subject));
    } catch { return explicitAtlasNoStoreJson({error:"regional projection unavailable"},503); }
  };
}
function projectEntries(input: ReleaseInput, scope: Scope, subject: string) {
  if (!input || input.subjectId!==subject || !uuid(input.scopeRevision) ||
      !(input.approvedPolicySha256 instanceof Set) || !Array.isArray(input.entries)) throw Error("invalid projection");
  const projected = input.entries.map(item => {
    const {policy,access,base,candidate,registry} = item;
    if (!access || access.subjectId!==subject) throw Error("invalid access");
    validateExplicitPolicy(policy,scope,subject,base.id,candidate,input.approvedPolicySha256);
    return {word:projectReviewedAtlasWord(base,scope,registry,candidate,access),mainline:policy.mainline,practiceMode:policy.practiceMode};
  });
  if (new Set(projected.map(item=>item.word.id)).size!==projected.length) throw Error("invalid projection");
  return projected;
}

export function scopedWordDetail(input: ReleaseInput, scope: Scope, subject: string, wordId: string) {
  const entry = projectEntries(input,scope,subject).find(item=>item.word.id===wordId);
  if (entry) return {...entry.word,scopeRevision:input.scopeRevision,...(entry.practiceMode==="text"?{textPromptOnly:true}:{})};
  return input.baselineDetail?.id===wordId ? {...input.baselineDetail,scopeRevision:input.scopeRevision} : undefined;
}

export function scopedWordList(input: ReleaseInput, scope: Scope, subject: string, includeExtensions = false) {
  const projected = projectEntries(input,scope,subject);
  const reviewed = projected.filter(item=>item.mainline || includeExtensions).map(({word,practiceMode,mainline})=>({
    id:word.id,word:word.word,chinese:word.chinese,imageUrl:word.imageUrl,category:word.category,
    pronunciation:word.pronunciation,reading:word.reading,readingSegments:word.readingSegments,
    targetLanguage:word.targetLanguage,audioUrls:word.audioUrls,
    ...(!mainline ? {mainlineExcluded:true} : {}),...(practiceMode==="text"?{textPromptOnly:true}:{}),
  }));
  const reviewedIds = new Set(projected.map(item=>item.word.id));
  const words = [...reviewed,...(input.baseline ?? []).flatMap(({card})=>reviewedIds.has(card.id)?[]:[card])];
  return {words,total:words.length,scopeRevision:input.scopeRevision};
}
export function readScopedWordsRelease(
  sql: Sql, subject: string, scope: Scope, baseline?: {kind:"list"} | {kind:"detail"; wordId:string},
  alternateLearning?: LearningDirection,
) {
  return readScopedWordsSnapshot(sql, subject, scope, async (tx, owner, current) => {
    const projection = alternateLearning ? {...current,learning:alternateLearning} : current;
    const release = await readScopedBrowseEvidenceInTransaction(tx, owner, projection, current.learning);
    const replaced = release.entries.map(entry => entry.base.id);
    return {
      ...release,
      ...(baseline?.kind === "list" ? {baseline:await readAtlasBaselineCards(tx, projection, replaced)} : {}),
      ...(baseline?.kind === "detail" && !replaced.includes(baseline.wordId)
        ? {baselineDetail:await readAtlasBaselineDetail(tx, projection, baseline.wordId)} : {}),
    };
  });
}

export const explicitAtlasWordsRoute = createExplicitAtlasWordsRoute({
  enabled:scopedAtlasEnabled,
  authenticatedSubject:async(req)=>{
    const { getVerifiedScopedSession } = await import("./scoped-auth-session");
    return (await getVerifiedScopedSession(req))?.subject ?? null;
  },
  read:async(_req,scope,subject,wordId)=>{
    const sql = getSql();
    if (!sql) throw new Error("regional projection unavailable");
    return readScopedWordsRelease(sql, subject, scope, wordId === undefined ? {kind:"list"} : {kind:"detail",wordId});
  },
});
