/** Categories and presets use the selected reviewed Atlas release. */
import { createHash } from "node:crypto";
import type { Sql } from "postgres";
import { localizeCatalogueTopic, readCatalogueTopics } from "./catalogue/topics";
import { explicitAtlasNoStoreJson, parseExplicitAtlasScope } from "./explicit-atlas-scope";
import type { LearningDirection, UiLang } from "./settings";
import { readScopedWordsSnapshot } from "./explicit-atlas-words-route";
import { readScopedBrowseReleaseInTransaction } from "./scoped-browse-release";
import { applyAustralianCategoryCopy } from "./australian-category-copy";
import { applyAustralianCategoryImage } from "./australian-category-images";
import { localizeTopicPresets, topicPresetsFor } from "./topic-presets";
import { getSql } from "./db";
import { readAtlasBaselineCards } from "./data";
import { scopedAtlasEnabled } from "./scoped-atlas-availability";

type Scope={destination:"japan"|"australia";learning:LearningDirection;ui:UiLang};
const digest=(x:unknown)=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
const hash=(x:unknown):x is string=>typeof x==="string" && /^[0-9a-f]{64}$/.test(x);
/** Test-draft schema only. DB rows and hashes do not prove reviewer identity,
 * media bytes, entitlement, or safe freshness after the transaction. */
export async function readTestDraftCategorySnapshot(sql:Sql,subjectId:string,scope:Scope):Promise<{categories:unknown[];presets:unknown[]}> {
 return sql.begin(async tx=>{
  await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
  const setting=await tx`SELECT destination,learning_direction FROM user_atlas_scope_settings WHERE user_id=${subjectId}::uuid`;
  if(setting.length!==1||setting[0].destination!==scope.destination||setting[0].learning_direction!==scope.learning)throw Error("scope unavailable");
  const rows=await tx`SELECT r.revision::text,r.source_sha256,r.payload_sha256,r.asset_evidence_sha256,r.payload FROM atlas_category_revision_draft r JOIN atlas_category_subject_grant_draft g ON g.revision=r.revision AND g.subject_id=${subjectId}::uuid AND g.allowed=true WHERE r.destination=${scope.destination} AND r.learning_direction=${scope.learning} AND r.ui_language=${scope.ui} AND r.state='test-approved'`;
  if(rows.length!==1)throw Error("review unavailable");
  const row=rows[0],topics=await readCatalogueTopics(tx),payload=row.payload;
  if(!hash(row.source_sha256)||!hash(row.payload_sha256)||!hash(row.asset_evidence_sha256)||row.source_sha256!==digest(topics)||row.payload_sha256!==digest(payload)||!payload||!Array.isArray(payload.categories)||!Array.isArray(payload.presets))throw Error("review unavailable");
  const ids=new Set(topics.map(topic=>topic.id)),selected=new Set<string>(),presetIds=new Set<string>();
  const requiredCategory=["id","name","nameZh","emoji","description","color","imageUrl"];
  for(const category of payload.categories){
   if(!category || typeof category!=="object" || Object.keys(category).some(k=>!requiredCategory.includes(k)&&k!=="descriptionEn") ||
      requiredCategory.some(k=>typeof category[k]!=="string") || !category.id || !category.name.trim() || !ids.has(category.id)||selected.has(category.id) ||
      (category.descriptionEn!==undefined&&typeof category.descriptionEn!=="string"))throw Error("category unavailable");
   selected.add(category.id);
  }
  for(const preset of payload.presets){
   if(!preset||typeof preset!=="object"||Object.keys(preset).sort().join(",")!=="categoryIds,id,isDefault,name"||typeof preset.id!=="string"||!preset.id||presetIds.has(preset.id)||typeof preset.name!=="string"||!preset.name.trim()||typeof preset.isDefault!=="boolean"||!Array.isArray(preset.categoryIds)||preset.categoryIds.some((id:unknown)=>typeof id!=="string"||!selected.has(id)))throw Error("preset unavailable");presetIds.add(preset.id);
  }
  return {categories:payload.categories,presets:payload.presets};
 });
}
export async function readScopedCategoriesRelease(sql: Sql, subject: string, scope: Scope, includeBaseline = false) {
  const {categories, presets, scopeRevision} = await readScopedWordsSnapshot(sql, subject, scope, async (tx, owner, current) => {
    const release = await readScopedBrowseReleaseInTransaction(tx, owner, current);
    const activeCategoryIds = new Set(release.entries.filter(entry => entry.mainline).map(entry => entry.word.category));
    const reviewedCategories = [...activeCategoryIds];
    if (includeBaseline) {
      const baseline = await readAtlasBaselineCards(tx,current,release.entries.map(entry => entry.word.id));
      for (const {card} of baseline) if (!card.mainlineExcluded) activeCategoryIds.add(card.category);
    }
    const topics = await readCatalogueTopics(tx);
    const visible = new Set(topics.map(topic => topic.id).filter(id => activeCategoryIds.has(id)));
    if (reviewedCategories.some(category => !visible.has(category))) throw Error("regional categories unavailable");
    const categories = topics
      .filter(topic => visible.has(topic.id))
      .map(topic => {
        const localized = localizeCatalogueTopic(topic, scope.ui);
        return scope.destination === "australia"
          ? applyAustralianCategoryImage(applyAustralianCategoryCopy(localized, scope.ui, "zh-en"), "zh-en")
          : localized;
      });
    return {categories, presets:localizeTopicPresets(scope.ui, visible, topicPresetsFor(scope.destination))};
  });
  return {categories, presets, scopeRevision};
}

type Dependencies={enabled:()=>boolean;authenticatedSubject:(request:Request)=>Promise<string|null>;read:(subject:string,scope:Scope)=>Promise<{categories:unknown[];presets:unknown[]}>};
export function createExplicitAtlasCategoriesRoute(deps:Dependencies){return async(req:Request):Promise<Response|undefined>=>{
 const parsed=parseExplicitAtlasScope(req);if(parsed.kind==="legacy")return undefined;
 if(parsed.kind==="invalid")return explicitAtlasNoStoreJson({error:"invalid regional request"},400);
 if(!deps.enabled())return explicitAtlasNoStoreJson({error:"regional projection unavailable"},503);
 try{const subject=await deps.authenticatedSubject(req);if(!subject)return explicitAtlasNoStoreJson({error:"unauthorized"},401);
  const result=await deps.read(subject,{destination:parsed.destination,learning:parsed.learning,ui:parsed.lang??"zh-Hant"});return explicitAtlasNoStoreJson(result);
 }catch{return explicitAtlasNoStoreJson({error:"regional projection unavailable"},503);}
};}
export const explicitAtlasCategoriesRoute = createExplicitAtlasCategoriesRoute({
  enabled: scopedAtlasEnabled,
  authenticatedSubject: async (req) => {
    const { getVerifiedScopedSession } = await import("./scoped-auth-session");
    return (await getVerifiedScopedSession(req))?.subject ?? null;
  },
  read: async (subject, scope) => {
    const sql = getSql();
    if (!sql) throw Error("regional categories unavailable");
    return readScopedCategoriesRelease(sql, subject, scope, true);
  },
});
