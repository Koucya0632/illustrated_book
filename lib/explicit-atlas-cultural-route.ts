/** Cultural collection backed by the same scoped reviewed release as practice. */
import type { Sql } from "postgres";
import { explicitAtlasNoStoreJson, parseExplicitAtlasScope } from "./explicit-atlas-scope";
import { readScopedBrowseReleaseInTransaction } from "./scoped-browse-release";
import type { Scope } from "./explicit-atlas-words-route";

export const AUSTRALIAN_CULTURAL_IDS = ["chikuwa", "hanpen", "konjac", "oden", "roasted-sweet-potato", "steamed-meat-bun"] as const;
const ids = new Set<string>(AUSTRALIAN_CULTURAL_IDS);
type Input = {subjectId:string;scopeRevision:string;entries:Awaited<ReturnType<typeof readScopedBrowseReleaseInTransaction>>["entries"]};
type Dependencies = {enabled:()=>boolean;authenticatedSubject:()=>Promise<string|null>;read:(subject:string,scope:Scope)=>Promise<Input>};
const uuid = (s:unknown):s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s);
/** Scope, release, publication and browsing authorization share one snapshot. */
export async function readCulturalSnapshot(sql:Sql,subject:string,scope:Scope):Promise<Input> {
 if(!uuid(subject))throw Error("unavailable");
 const snapshot=await sql.begin(async tx=>{
  await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
  const rows=await tx`SELECT revision::text AS revision FROM user_atlas_scope_settings WHERE user_id=${subject}::uuid AND destination=${scope.destination} AND learning_direction=${scope.learning}`;
  if(rows.length!==1||!uuid(rows[0].revision))throw Error("unavailable");
  const scopeRevision=rows[0].revision as string;
  const release=await readScopedBrowseReleaseInTransaction(tx,subject,{...scope,revision:scopeRevision});
  return {subjectId:subject,scopeRevision,entries:release.entries,releaseRevision:release.revision};
 });
 const current=await sql`SELECT s.revision::text AS revision FROM user_atlas_scope_settings s JOIN atlas_scoped_queue_releases r ON r.revision=${snapshot.releaseRevision}::uuid AND r.revoked_at IS NULL WHERE s.user_id=${subject}::uuid AND s.destination=${scope.destination} AND s.learning_direction=${scope.learning}`;
 if(current.length!==1||current[0].revision!==snapshot.scopeRevision)throw Error("scope changed");
 return snapshot;
}
export function createCulturalExtensionRoute(deps:Dependencies) {
 return async (request:Request):Promise<Response> => {
  const parsed=parseExplicitAtlasScope(request);
  if(parsed.kind!=="explicit") return explicitAtlasNoStoreJson({error:"invalid regional request"},400);
  if(!deps.enabled()) return explicitAtlasNoStoreJson({error:"unavailable"},503);
  try {
   const subject=await deps.authenticatedSubject();if(!subject) return explicitAtlasNoStoreJson({error:"unauthorized"},401);
   if(parsed.destination!=="australia") return explicitAtlasNoStoreJson({error:"not found"},404);
   const scope:Scope={destination:parsed.destination,learning:parsed.learning,ui:parsed.lang??"zh-Hant"};
   const input=await deps.read(subject,scope);
   if(input.subjectId!==subject||!uuid(input.scopeRevision)||!Array.isArray(input.entries))throw Error("unavailable");
   const selected=input.entries.filter(e=>ids.has(e.word.id));
   if(selected.length!==ids.size||new Set(selected.map(e=>e.word.id)).size!==ids.size||selected.some(e=>e.mainline!==false||(e.word.id==="hanpen"&&e.practiceMode!=="text")))throw Error("unavailable");
   const words=selected.map(({word})=>({id:word.id,word:word.word,chinese:word.chinese,imageUrl:word.imageUrl}));
   return explicitAtlasNoStoreJson({subject,scopeRevision:input.scopeRevision,words});
  } catch { return explicitAtlasNoStoreJson({error:"unavailable"},503); }
 };
}
