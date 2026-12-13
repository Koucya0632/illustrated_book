import { explicitAtlasNoStoreJson } from "./explicit-atlas-scope";
/** The verifier must independently establish that every supported destination
 * and learning direction has authorized catalogue and practice data. */
export function createAtlasCapabilityHandler(deps:{enabled:()=>boolean;authenticatedUser:()=>Promise<string|null>;allFourReady:(subject:string)=>Promise<boolean>}) {
 return async()=>{
  if(!deps.enabled())return explicitAtlasNoStoreJson({error:"unavailable"},503);
  try { const subject=await deps.authenticatedUser();if(!subject)return explicitAtlasNoStoreJson({error:"unauthorized"},401);
   if(!(await deps.allFourReady(subject)))return explicitAtlasNoStoreJson({error:"unavailable"},503);
   return explicitAtlasNoStoreJson({subject,allFourReady:true});
  }catch{return explicitAtlasNoStoreJson({error:"unavailable"},503);}
 };
}
