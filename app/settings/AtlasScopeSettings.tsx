"use client";
import {useEffect,useId,useState} from "react";
import {createClient} from "@/lib/supabase/client";
import {AtlasScopeEditor,type EditorView,type Selection} from "@/lib/atlas-scope-editor";
import {saveAtlasScope} from "@/lib/atlas-scope-client";
import type {UiLang} from "@/lib/settings";

const labels:Record<UiLang,{destination:string;language:string;japan:string;australia:string;japanese:string;english:string;save:string;reload:string;conflict:string;error:string}>={
 "zh-Hant":{destination:"目的地",language:"學習語言",japan:"日本",australia:"澳洲",japanese:"日文",english:"英文",save:"儲存",reload:"重新載入",conflict:"設定已在其他地方變更，請重新載入。",error:"目前無法儲存。"},
 "zh-Hans":{destination:"目的地",language:"学习语言",japan:"日本",australia:"澳大利亚",japanese:"日语",english:"英语",save:"保存",reload:"重新加载",conflict:"设置已在其他地方更改，请重新加载。",error:"目前无法保存。"},
 en:{destination:"Destination",language:"Learning language",japan:"Japan",australia:"Australia",japanese:"Japanese",english:"English",save:"Save",reload:"Reload",conflict:"Settings changed elsewhere. Reload to continue.",error:"Could not save."},
 ja:{destination:"目的地",language:"学習言語",japan:"日本",australia:"オーストラリア",japanese:"日本語",english:"英語",save:"保存",reload:"再読み込み",conflict:"別の場所で設定が変更されました。再読み込みしてください。",error:"保存できませんでした。"},
};
export default function AtlasScopeSettings({uiLang,onAvailable,authClient,request}:{uiLang:UiLang;onAvailable:(ready:boolean)=>void;authClient?:ReturnType<typeof createClient>;request?:typeof fetch}){
 const [view,setView]=useState<EditorView|null>(null),[editor,setEditor]=useState<AtlasScopeEditor|null>(null);
 const groupId=useId();
 useEffect(()=>{
  const auth=authClient??createClient();let closed=false;const pending=new Set<string>();const origin=globalThis.crypto.randomUUID();
  const model=new AtlasScopeEditor({session:async()=>{const s=(await auth.auth.getSession()).data.session;return s?{subject:s.user.id,token:s.access_token}:null;},request:request??fetch,save:(input,signal,token)=>saveAtlasScope(input,signal,token,origin),publish:value=>{if(!closed){setView(value);onAvailable(value!==null);}}});
  setEditor(model);
  const load=()=>{if(!pending.size)void model.load();};
  const invalidate=(message:unknown)=>{if(message && typeof message==="object" && "origin" in message && (message as {origin:unknown}).origin===origin)return;model.invalidate();if(message && typeof message==="object" && "id" in message && "phase" in message){const {id,phase}=message as {id:unknown;phase:unknown};if(typeof id==="string"&&phase==="pending")pending.add(id);if(typeof id==="string"&&phase==="finished")pending.delete(id);}load();};
  const local=(event:Event)=>invalidate((event as CustomEvent).detail);
  const storage=(event:StorageEvent)=>{if(event.key==="tuji:atlas-scope-changed")try{invalidate(JSON.parse(event.newValue??"null"));}catch{invalidate(null);}};
  const channel=typeof BroadcastChannel!=="undefined"?new BroadcastChannel("tuji:atlas-scope-changed"):null;if(channel)channel.onmessage=event=>invalidate(event.data);
  const {data:{subscription}}=auth.auth.onAuthStateChange(()=>{model.invalidate();setTimeout(()=>{if(!closed)load();},0);});
  const focus=()=>{if(!pending.size)void model.revalidate();};
  window.addEventListener("tuji:atlas-scope-changed",local);window.addEventListener("storage",storage);window.addEventListener("focus",focus);load();
  return()=>{closed=true;model.invalidate();setEditor(null);onAvailable(false);subscription.unsubscribe();channel?.close();window.removeEventListener("tuji:atlas-scope-changed",local);window.removeEventListener("storage",storage);window.removeEventListener("focus",focus);};
 },[onAvailable,authClient,request]);
 if(!view||!editor)return null;
 const text=labels[uiLang],selected=view.selection,disabled=view.status==="saving";
 const change=(patch:Partial<Selection>)=>{if(!selected){if(patch.destination)editor.edit(view.ticket,{destination:patch.destination,learningDirection:"zh-en"});else if(patch.learningDirection)editor.edit(view.ticket,{destination:"japan",learningDirection:patch.learningDirection});}else editor.edit(view.ticket,{...selected,...patch});};
 return <div className="space-y-3 py-3" data-testid="atlas-scope-settings">
  <fieldset disabled={disabled}><legend>{text.destination}</legend>{(["japan","australia"] as const).map(value=><label key={value} className="mr-4"><input type="radio" name={`atlas-destination-${groupId}`} checked={selected?.destination===value} onChange={()=>change({destination:value})}/>{text[value]}</label>)}</fieldset>
  <fieldset disabled={disabled}><legend>{text.language}</legend>{(["zh-ja","zh-en"] as const).map(value=><label key={value} className="mr-4"><input type="radio" name={`atlas-language-${groupId}`} checked={selected?.learningDirection===value} onChange={()=>change({learningDirection:value})}/>{value==="zh-ja"?text.japanese:text.english}</label>)}</fieldset>
  <button disabled={disabled||!selected||view.status==="conflict"} onClick={()=>void editor.save(view.ticket)}>{text.save}</button>
  {view.status==="conflict"&&<p role="alert">{text.conflict} <button onClick={()=>void editor.load()}>{text.reload}</button></p>}
  {view.status==="error"&&<p role="alert">{text.error}</p>}
 </div>;
}
