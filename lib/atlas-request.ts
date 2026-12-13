import type { AtlasScopeSettings } from "./atlas-scope-settings";
import { studyDeckFor, type UiLang, type UserSettings } from "./settings";

export type AtlasBrowserSelection = AtlasScopeSettings & {subject:string};

export function effectiveAtlasSettings(settings: UserSettings, selection: AtlasScopeSettings|null): UserSettings {
  return selection ? {
    ...settings, destination:selection.destination, learningDirection:selection.learningDirection,
    studyDecks:[studyDeckFor(selection.learningDirection)],
  } : settings;
}

/** Use only for catalogue/practice endpoints that implement explicit scope. */
export function atlasRequestPath(path:string, selection:AtlasScopeSettings|null, language:UiLang) {
  if (!selection) return path;
  const url=new URL(path,"https://tuji.nexflow.team");
  url.searchParams.set("regionalProjection","1");
  url.searchParams.set("destination",selection.destination);
  url.searchParams.set("learning",selection.learningDirection);
  url.searchParams.set("lang",language);
  return url.pathname+url.search;
}

export function atlasResponseMatches(body:unknown, selection:AtlasScopeSettings|null) {
  return !selection || (!!body && typeof body==="object" && "scopeRevision" in body && body.scopeRevision===selection.revision);
}
