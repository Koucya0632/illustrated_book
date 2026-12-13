/** Default-off search over server-reviewed, scope-authorized projections. */
import { createHash } from "node:crypto";
import { explicitAtlasNoStoreJson, parseExplicitAtlasScope } from "./explicit-atlas-scope";
import { parseIntParam } from "./http/int-param";
import { validateExplicitPolicy, type ExplicitPolicyEvidence } from "./explicit-atlas-policy";
import { projectReviewedAtlasWord, type ReviewedAtlasCandidate, type ReviewedAtlasRegistry, type ServerAtlasAccessDecision } from "./reviewed-atlas-projector";
import type { LearningDirection, UiLang } from "./settings";
import type { Word } from "../types";
import type { Sql } from "postgres";
import { getSql } from "./db";
import { readScopedWordsRelease } from "./explicit-atlas-words-route";
import { scopedAtlasEnabled } from "./scoped-atlas-availability";

type Scope={destination:"japan"|"australia";learning:LearningDirection;ui:UiLang};
type SearchEvidence={wordId:string;subjectId:string;destination:Scope["destination"];learning:LearningDirection;ui:UiLang;terms:string[];practiceMode:"text"|"image";candidateSha256:string};
type SearchInput={base:Word;candidate:ReviewedAtlasCandidate;registry:ReviewedAtlasRegistry;access:ServerAtlasAccessDecision;policy:ExplicitPolicyEvidence;evidence:SearchEvidence};
type Dependencies={enabled:()=>boolean;read:(request:Request,scope:Scope)=>Promise<{subjectId:string;entries:readonly SearchInput[];approvedPolicySha256:ReadonlySet<string>;approvedSearchSha256:ReadonlySet<string>;
  scopeRevision?: string; baseline?: Awaited<ReturnType<typeof readScopedWordsRelease>>["baseline"]}>};
const digest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fold = (value:string) => value.normalize("NFKC").toLocaleLowerCase();
/** `read` and approval set must be supplied by a trusted server provider; the
 * function cannot independently prove pool completeness or account freshness. */
export function createExplicitAtlasSearchRoute(deps:Dependencies){
 return async function handle(req:Request):Promise<Response|undefined>{
  const parsed=parseExplicitAtlasScope(req);
  if(parsed.kind==="legacy")return undefined;
  if(parsed.kind==="invalid")return explicitAtlasNoStoreJson({error:"invalid regional request"},400);
  if(!deps.enabled())return explicitAtlasNoStoreJson({error:"regional projection unavailable"},503);
  try {
   const scope={destination:parsed.destination,learning:parsed.learning,ui:parsed.lang??"zh-Hant"};
   const queryParams=new URL(req.url).searchParams, query=(queryParams.get("q")??"").trim();
   const limit=parseIntParam(queryParams.get("limit"),50,{max:200});
   const needle=fold(query);
   const input=await deps.read(req,scope);
   if(!input || typeof input.subjectId!=="string" || !input.subjectId.trim() || !(input.approvedPolicySha256 instanceof Set) || !(input.approvedSearchSha256 instanceof Set) || !Array.isArray(input.entries))throw Error("search evidence unavailable");
   const seen=new Set<string>();
   const matches=input.entries.flatMap(item=>{
    const {base,candidate,registry,access,evidence,policy}=item;
    if(!access || input.subjectId!==access.subjectId)throw Error("search access unavailable");
    validateExplicitPolicy(policy,scope,input.subjectId,base.id,candidate,input.approvedPolicySha256);
    const practiceMode=policy.practiceMode;
    if(!evidence || evidence.wordId!==base.id || evidence.subjectId!==access.subjectId || evidence.destination!==scope.destination || evidence.learning!==scope.learning || evidence.ui!==scope.ui || evidence.candidateSha256!==digest(candidate) || evidence.practiceMode!==practiceMode || !Array.isArray(evidence.terms) || !evidence.terms.length || evidence.terms.some((t:unknown)=>typeof t!=="string"||!t.trim()) || !input.approvedSearchSha256.has(digest(evidence)) || seen.has(base.id))throw Error("search evidence unavailable");
    seen.add(base.id);
    const word=projectReviewedAtlasWord(base,scope,registry,candidate,access);
    const text=fold([word.word,word.chinese,...evidence.terms].join(" "));
    if(!needle || !text.includes(needle))return [];
    return [{id:word.id,word:word.word,chinese:word.chinese,imageUrl:word.imageUrl,category:word.category,pronunciation:word.pronunciation,reading:word.reading,readingSegments:word.readingSegments,targetLanguage:word.targetLanguage,audioUrls:word.audioUrls,...(practiceMode==="text"?{textPromptOnly:true}:{})}];
   });
   const unaffected=needle ? (input.baseline ?? []).flatMap(({card,terms}) =>
     !seen.has(card.id) && fold([card.word,card.chinese,card.category,...terms].join(" ")).includes(needle) ? [card] : []) : [];
   return explicitAtlasNoStoreJson({results:[...matches,...unaffected].slice(0,limit),query,limit,scopeRevision:input.scopeRevision});
  }catch{return explicitAtlasNoStoreJson({error:"regional projection unavailable"},503);}
 };
}
export async function readScopedSearchRelease(sql: Sql, subject: string, scope: Scope, includeBaseline = false) {
  const release = await readScopedWordsRelease(sql, subject, scope, includeBaseline ? {kind:"list"} : undefined);
  const approvedSearchSha256 = new Set<string>();
  const entries = release.entries.map(item => {
    const wordId = item.base.id;
    const terms = new Set<string>([item.base.word]);
    for (const language of ["en", "ja"] as const) {
      const entry = item.registry.mentionCatalogue[language][wordId];
      if (entry?.reviewDestinations.includes(scope.destination)) {
        for (const term of entry.terms) terms.add(term);
      }
    }
    const evidence: SearchEvidence = {
      ...scope,
      wordId,
      subjectId: release.subjectId,
      terms: [...terms],
      practiceMode: item.policy.practiceMode,
      candidateSha256: item.policy.candidateSha256,
    };
    approvedSearchSha256.add(digest(evidence));
    return {...item, evidence};
  });
  return {...release, entries, approvedSearchSha256};
}

export const explicitAtlasSearchRoute = createExplicitAtlasSearchRoute({
  enabled: scopedAtlasEnabled,
  read: async (request, scope) => {
    const { getVerifiedScopedSession } = await import("./scoped-auth-session");
    const session = await getVerifiedScopedSession(request);
    const sql = getSql();
    if (!session || !sql) throw Error("regional search unavailable");
    return readScopedSearchRelease(sql, session.subject, scope, true);
  },
});
