"use client";
import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import type { UiLang } from "@/lib/settings";

type Entry={id:string;word:string;chinese:string;imageUrl:string};
type Bundle={subject:string;scopeRevision:string;words:Entry[]};
/** The page supplies UI language; identity and scope are rechecked by the server. */
export function CulturalExtension({uiLang}:{uiLang:UiLang}) {
 const [result,setResult]=useState<Bundle|null>(null);
 useEffect(()=>{
  const auth=createClient(), controller=new AbortController();let generation=0,closed=false;
  const pending=new Set<string>();
  async function load(){
   const mine=++generation;setResult(null);
   if(pending.size)return;
   try{
    const initial=(await auth.auth.getSession()).data.session;
    if(!initial?.user?.id||!initial.access_token)return;
    const first=await fetch("/api/users/atlas-scope",{cache:"no-store",signal:controller.signal});if(!first.ok)return;
    const a=await first.json();if(a.subject!==initial.user.id||a.scope?.destination!=="australia"||!a.scope?.revision)return;
    const params=new URLSearchParams({regionalProjection:"1",destination:"australia",learning:a.scope.learningDirection,lang:uiLang});
    const response=await fetch(`/api/atlas/cultural-extension?${params}`,{cache:"no-store",signal:controller.signal});if(!response.ok)return;
    const data:Bundle=await response.json();
    const last=await fetch("/api/users/atlas-scope",{cache:"no-store",signal:controller.signal});if(!last.ok)return;
    const b=await last.json();const current=(await auth.auth.getSession()).data.session;
    if(closed||mine!==generation||current?.access_token!==initial.access_token||current.user.id!==initial.user.id||b.subject!==initial.user.id||b.scope?.revision!==a.scope.revision||data.subject!==initial.user.id||data.scopeRevision!==a.scope.revision||!Array.isArray(data.words)||data.words.length!==6)return;
    setResult(data);
   }catch{/* unavailable capability stays hidden */}
  }
  const {data:{subscription}}=auth.auth.onAuthStateChange(()=>{generation++;setResult(null);setTimeout(()=>{if(!closed)void load();},0);});
  const refresh=()=>{void load();};
  const hide=()=>{generation++;setResult(null);};
  // Invalidation is only a signal to recheck the server, never authorization.
  const scopeChanged=(message:unknown)=>{
   hide();
   if(message && typeof message==="object" && "id" in message && "phase" in message){
    const {id,phase}=message as {id:unknown;phase:unknown};
    if(typeof id==="string" && phase==="pending")pending.add(id);
    if(typeof id==="string" && phase==="finished")pending.delete(id);
   }
   if(!pending.size)void load();
  };
  const local=(event:Event)=>scopeChanged((event as CustomEvent).detail);
  const storage=(event:StorageEvent)=>{if(event.key==="tuji:atlas-scope-changed") {try{scopeChanged(JSON.parse(event.newValue??"null"));}catch{scopeChanged(null);}}};
  const channel=typeof BroadcastChannel!=="undefined"?new BroadcastChannel("tuji:atlas-scope-changed"):null;
  if(channel)channel.onmessage=event=>scopeChanged(event.data);
  window.addEventListener("focus",refresh);window.addEventListener("blur",hide);
  window.addEventListener("pointerdown",refresh,true);window.addEventListener("keydown",refresh,true);
  window.addEventListener("tuji:atlas-scope-changed",local);window.addEventListener("storage",storage);void load();
  return ()=>{closed=true;generation++;controller.abort();subscription.unsubscribe();channel?.close();window.removeEventListener("focus",refresh);window.removeEventListener("blur",hide);window.removeEventListener("pointerdown",refresh,true);window.removeEventListener("keydown",refresh,true);window.removeEventListener("tuji:atlas-scope-changed",local);window.removeEventListener("storage",storage);};
 },[uiLang]);
 if(!result)return null;
 const label:Record<UiLang,string>={"zh-Hant":"文化與延伸","zh-Hans":"文化与延伸",en:"Culture and more",ja:"文化と関連する言葉"};
 return <section className="mb-6" aria-label={label[uiLang]}><h2 className="mb-3 text-lg font-bold">{label[uiLang]}</h2><div className="grid grid-cols-2 gap-3 sm:grid-cols-3">{result.words.map(w=><article key={w.id} className="rounded-2xl bg-white p-3 shadow-card"><img src={w.imageUrl} alt="" className="h-28 w-full object-contain"/><div className="font-bold">{w.word}</div><div className="text-sm">{w.chinese}</div></article>)}</div></section>;
}
