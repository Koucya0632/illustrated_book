import "server-only";
import { cache } from "react";
import { getSql } from "./db";
import { getVerifiedScopedSession } from "./scoped-auth-session";
import { configuredScopedAtlasReview, scopedAtlasAvailableForSession } from "./scoped-atlas-availability";
import { readAtlasScope } from "./atlas-scope-settings-db";
import { readScopedWordsRelease, scopedWordDetail, scopedWordList } from "./explicit-atlas-words-route";
import { readScopedCategoriesRelease } from "./explicit-atlas-categories-route";
import type { AtlasScopeSettings } from "./atlas-scope-settings";
import type { LearningDirection, UiLang } from "./settings";

export type WebAtlasSelection = AtlasScopeSettings & {subject:string};

function database() {
  const sql = getSql();
  if (!sql) throw Error("Atlas catalogue unavailable");
  return sql;
}

/** Request-local only. The value never enters a shared cache. */
export const getWebAtlasSelection = cache(async (): Promise<WebAtlasSelection | null> => {
  const artifact = configuredScopedAtlasReview();
  if (!artifact) return null;
  const session = await getVerifiedScopedSession(new Request("https://tuji.nexflow.team/"));
  if (!session) return null;
  const sql = database();
  const scope = await readAtlasScope(sql,session.subject);
  if (!scope) return null;
  if (!await scopedAtlasAvailableForSession(sql,session.subject,session.sessionId,artifact)) {
    throw Error("Atlas catalogue unavailable");
  }
  return {...scope,subject:session.subject};
});

export const getWebAtlasCategories = cache(async (lang:UiLang, selection:WebAtlasSelection) => {
  const scope = {destination:selection.destination,learning:selection.learningDirection,ui:lang};
  const result = await readScopedCategoriesRelease(database(),selection.subject,scope,true);
  if (result.scopeRevision!==selection.revision) throw Error("Atlas selection changed");
  return result;
});

export async function getWebAtlasWords(lang:UiLang, selection:WebAtlasSelection, includeExtensions = false) {
  const scope = {destination:selection.destination,learning:selection.learningDirection,ui:lang};
  const result = await readScopedWordsRelease(database(),selection.subject,scope,{kind:"list"});
  if (result.scopeRevision!==selection.revision) throw Error("Atlas selection changed");
  return scopedWordList(result,scope,selection.subject,includeExtensions).words;
}

export async function getWebAtlasWord(id:string, lang:UiLang, selection:WebAtlasSelection, alternateLearning?:LearningDirection) {
  const scope = {destination:selection.destination,learning:selection.learningDirection,ui:lang};
  const result = await readScopedWordsRelease(database(),selection.subject,scope,{kind:"detail",wordId:id},alternateLearning);
  if (result.scopeRevision!==selection.revision) throw Error("Atlas selection changed");
  return scopedWordDetail(result,alternateLearning ? {...scope,learning:alternateLearning} : scope,selection.subject,id);
}
