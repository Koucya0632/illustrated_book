"use client";
import type { AtlasScopeBoundWrite } from "./atlas-scope-settings";
export type ScopeInvalidation = {id:string;phase:"pending"|"finished";origin?:string};
/** Signals only. Recipients revalidate identity, scope and rights server-side. */
export function invalidateAtlasScope(signal:ScopeInvalidation):void {
 if(typeof window==="undefined")return;
 window.dispatchEvent(new CustomEvent("tuji:atlas-scope-changed",{detail:signal}));
 try { window.localStorage.setItem("tuji:atlas-scope-changed",JSON.stringify(signal)); } catch { /* storage may be unavailable */ }
 try { if(typeof BroadcastChannel!=="undefined") { const channel=new BroadcastChannel("tuji:atlas-scope-changed");channel.postMessage(signal);channel.close(); } } catch { /* interaction revalidation remains in force */ }
}
/** Subject and revision are consistency checks; the server authorizes writes. */
export async function saveAtlasScope(input:AtlasScopeBoundWrite, signal?:AbortSignal, accessToken?:string, origin?:string):Promise<Response> {
 const id=globalThis.crypto.randomUUID();
 invalidateAtlasScope({id,phase:"pending",...(origin?{origin}:{})});
 try {
  return await fetch("/api/users/atlas-scope",{method:"PUT",cache:"no-store",credentials:accessToken?"omit":"same-origin",headers:{"Content-Type":"application/json",...(accessToken?{Authorization:`Bearer ${accessToken}`}:{})},body:JSON.stringify(input),signal});
 } finally { invalidateAtlasScope({id,phase:"finished",...(origin?{origin}:{})}); }
}
