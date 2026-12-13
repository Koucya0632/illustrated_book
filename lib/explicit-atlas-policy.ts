/** A provider must obtain these values from a trusted, scope-specific policy
 * source. A digest only binds fields; it is not itself approval or authority. */
import { createHash } from "node:crypto";
import type { LearningDirection, UiLang } from "./settings";
import excludedIds from "../data/australian-mainline-excluded-ids.json";

export type ExplicitPolicyScope={destination:"japan"|"australia";learning:LearningDirection;ui:UiLang};
export type ExplicitPolicyEvidence={wordId:string;subjectId:string;destination:ExplicitPolicyScope["destination"];
  learning:LearningDirection;ui:UiLang;candidateSha256:string;mainline:boolean;practiceMode:"text"|"image"};
// User-approved Australian cultural/extension placement. This is a rejection
// guard, not a cultural catalogue, an access grant, or a legacy filter.
const australianCulturalExtension = new Set([
  "chikuwa", "hanpen", "konjac", "oden", "roasted-sweet-potato", "steamed-meat-bun",
]);
const australianExcludedMainline = new Set<string>(excludedIds);
export const explicitPolicyDigest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function validateExplicitPolicy(policy:ExplicitPolicyEvidence,scope:ExplicitPolicyScope,subjectId:string,wordId:string,candidate:unknown,approved:ReadonlySet<string>):void {
  if(!policy || policy.subjectId!==subjectId || policy.wordId!==wordId || policy.destination!==scope.destination || policy.learning!==scope.learning || policy.ui!==scope.ui || policy.candidateSha256!==explicitPolicyDigest(candidate) || typeof policy.mainline!=="boolean" || !["text","image"].includes(policy.practiceMode) || !approved.has(explicitPolicyDigest(policy))) throw new Error("invalid policy");
  if(scope.destination === "australia" && australianCulturalExtension.has(wordId) && policy.mainline) throw new Error("invalid policy");
  if(scope.destination === "australia" && australianExcludedMainline.has(wordId) && policy.mainline) throw new Error("invalid policy");
  // Australian hanpen remains available as cultural content, but its picture
  // is not sufficiently distinct for either learning direction's quiz.
  if(scope.destination === "australia" && wordId === "hanpen" && policy.practiceMode !== "text") throw new Error("invalid policy");
}
