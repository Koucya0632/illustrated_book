import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import React, {act} from "react";
import {createRoot} from "react-dom/client";
import AtlasScopeSettings from "../app/settings/AtlasScopeSettings";
const {JSDOM}=createRequire(import.meta.url)(process.env.TUJI_TEST_JSDOM ?? "jsdom");
const subject="00000000-0000-4000-8000-000000000001",revision="10000000-0000-4000-8000-000000000001";
const flush=()=>new Promise<void>(resolve=>setTimeout(resolve,0));
test("real settings UI preserves own 409 draft while invalidating the other editor",async()=>{
 const dom=new JSDOM("<div id='a'></div><div id='b'></div>",{url:"https://example.test"});
 const old={window:globalThis.window,document:globalThis.document,Event:globalThis.Event,CustomEvent:globalThis.CustomEvent,fetch:globalThis.fetch,BroadcastChannel:globalThis.BroadcastChannel};
 let putResolve!:(r:Response)=>void,putBody:any,otherSignals=0,serverRevision=revision;
 const waitPut=new Promise<Response>(resolve=>{putResolve=resolve;});
 const session={user:{id:subject},access_token:"token-a"};
 const auth={auth:{getSession:async()=>({data:{session}}),onAuthStateChange:()=>({data:{subscription:{unsubscribe(){}}}})}} as never;
 const transport:typeof fetch=async(url,init)=>{if(init?.method==="PUT"){putBody=JSON.parse(String(init.body));return waitPut;}if(String(url).includes("capability"))return Response.json({subject,allFourReady:true});return Response.json({subject,scope:{destination:"japan",learningDirection:"zh-ja",revision:serverRevision}});};
 class FakeBroadcast {static all=new Set<FakeBroadcast>();onmessage:((e:{data:unknown})=>void)|null=null;constructor(public name:string){FakeBroadcast.all.add(this);}postMessage(data:unknown){for(const peer of FakeBroadcast.all)if(peer!==this&&peer.name===this.name){otherSignals++;peer.onmessage?.({data});}}close(){FakeBroadcast.all.delete(this);}}
 const rootA=createRoot(dom.window.document.getElementById("a")!),rootB=createRoot(dom.window.document.getElementById("b")!);
 try{
  Object.assign(globalThis,{window:dom.window,document:dom.window.document,Event:dom.window.Event,CustomEvent:dom.window.CustomEvent,fetch:transport,BroadcastChannel:FakeBroadcast,IS_REACT_ACT_ENVIRONMENT:true});
  await act(async()=>{rootA.render(<AtlasScopeSettings uiLang="zh-Hant" onAvailable={()=>{}} authClient={auth} request={transport}/>);rootB.render(<AtlasScopeSettings uiLang="zh-Hant" onAvailable={()=>{}} authClient={auth} request={transport}/>);await flush();await flush();});
  const a=dom.window.document.getElementById("a")!,b=dom.window.document.getElementById("b")!;
  assert.equal(a.querySelectorAll("input").length,4);assert.equal(b.querySelectorAll("input").length,4);
  await act(async()=>{(a.querySelectorAll("input")[1] as HTMLInputElement).click();await flush();});
  assert.equal((a.querySelectorAll("input")[1] as HTMLInputElement).checked,true,"draft selection must be applied before focus");
  await act(async()=>{dom.window.dispatchEvent(new dom.window.Event("focus"));await flush();await flush();});
  assert.equal((a.querySelectorAll("input")[1] as HTMLInputElement).checked,true,"focus must retain an unchanged draft");
  await act(async()=>{(a.querySelector("button") as HTMLButtonElement).click();await flush();});
  assert.equal(putBody.destination,"australia");assert.equal(putBody.expectedRevision,revision);
  assert.equal((a.querySelector("button") as HTMLButtonElement).disabled,true);assert.equal(b.querySelectorAll("input").length,0);assert.ok(otherSignals>0);
  await act(async()=>{dom.window.dispatchEvent(new dom.window.Event("focus"));await flush();await flush();});
  assert.equal((a.querySelector("button") as HTMLButtonElement).disabled,true,"focus must not cancel the pending save");
  await act(async()=>{putResolve(Response.json({error:"conflict"},{status:409}));await flush();await flush();});
  assert.match(a.textContent!,/設定已在其他地方變更/);assert.equal((a.querySelectorAll("input")[1] as HTMLInputElement).checked,true);assert.equal(b.querySelectorAll("input").length,4);
  await act(async()=>{dom.window.dispatchEvent(new dom.window.Event("focus"));await flush();await flush();});
  assert.match(a.textContent!,/設定已在其他地方變更/,"unchanged server revision must preserve conflict and draft");
  serverRevision="10000000-0000-4000-8000-000000000099";
  await act(async()=>{dom.window.dispatchEvent(new dom.window.Event("focus"));await flush();await flush();});
  assert.equal(a.querySelectorAll("input").length,0,"changed server revision must invalidate stale data");
 }finally{await act(async()=>{rootA.unmount();rootB.unmount();});Object.assign(globalThis,old);dom.window.close();}
});

test("real settings UI accepts success and discards a delayed save after observed account ABA",async()=>{
 const dom=new JSDOM("<div id='a'></div>",{url:"https://example.test"});
 const old={window:globalThis.window,document:globalThis.document,Event:globalThis.Event,CustomEvent:globalThis.CustomEvent,fetch:globalThis.fetch,BroadcastChannel:globalThis.BroadcastChannel};
 const accountB="00000000-0000-4000-8000-000000000002",newRevision="10000000-0000-4000-8000-000000000002";
 let current=subject,authChanged:()=>void=()=>{},pendingResolve!:(r:Response)=>void,putCount=0,stored={destination:"japan",learningDirection:"zh-ja",revision};
 const delayed=new Promise<Response>(resolve=>{pendingResolve=resolve;});
 const auth={auth:{getSession:async()=>({data:{session:{user:{id:current},access_token:current===subject?"token-a":"token-b"}}}),onAuthStateChange:(listener:()=>void)=>{authChanged=listener;return {data:{subscription:{unsubscribe(){}}}};}}} as never;
 const transport:typeof fetch=async(url,init)=>{const token=new Headers(init?.headers).get("Authorization");const owner=token==="Bearer token-a"?subject:accountB;
  if(init?.method==="PUT"){putCount++;if(putCount===2)return delayed;stored={destination:"australia",learningDirection:"zh-en",revision:newRevision};return Response.json({subject:owner,scope:stored});}
  if(String(url).includes("capability"))return Response.json({subject:owner,allFourReady:true});return Response.json({subject:owner,scope:stored});};
 class FakeBroadcast {onmessage:((e:{data:unknown})=>void)|null=null;constructor(_name:string){}postMessage(_data:unknown){}close(){}}
 const root=createRoot(dom.window.document.getElementById("a")!);
 try{
  Object.assign(globalThis,{window:dom.window,document:dom.window.document,Event:dom.window.Event,CustomEvent:dom.window.CustomEvent,fetch:transport,BroadcastChannel:FakeBroadcast,IS_REACT_ACT_ENVIRONMENT:true});
  await act(async()=>{root.render(<AtlasScopeSettings uiLang="zh-Hant" onAvailable={()=>{}} authClient={auth} request={transport}/>);await flush();await flush();});
  const a=dom.window.document.getElementById("a")!;
  await act(async()=>{(a.querySelectorAll("input")[1] as HTMLInputElement).click();(a.querySelectorAll("input")[3] as HTMLInputElement).click();await flush();});
  await act(async()=>{(a.querySelector("button") as HTMLButtonElement).click();await flush();await flush();});
  assert.equal(putCount,1);assert.equal((a.querySelectorAll("input")[1] as HTMLInputElement).checked,true);assert.equal((a.querySelectorAll("input")[3] as HTMLInputElement).checked,true);
  await act(async()=>{(a.querySelectorAll("input")[0] as HTMLInputElement).click();await flush();});
  await act(async()=>{(a.querySelector("button") as HTMLButtonElement).click();await flush();});assert.equal(putCount,2);
  await act(async()=>{current=accountB;authChanged();await flush();current=subject;authChanged();await flush();await flush();});
  await act(async()=>{pendingResolve(Response.json({subject,scope:{destination:"japan",learningDirection:"zh-en",revision}}));await flush();await flush();});
  assert.equal((a.querySelectorAll("input")[1] as HTMLInputElement).checked,true,"old response must not replace the reloaded selection");
 }finally{await act(async()=>{root.unmount();});Object.assign(globalThis,old);dom.window.close();}
});

test("real settings UI discards its delayed save when another editor begins a concurrent save",async()=>{
 const dom=new JSDOM("<div id='a'></div>",{url:"https://example.test"});
 const old={window:globalThis.window,document:globalThis.document,Event:globalThis.Event,CustomEvent:globalThis.CustomEvent,fetch:globalThis.fetch,BroadcastChannel:globalThis.BroadcastChannel};
 const accountB="00000000-0000-4000-8000-000000000002",newRevision="10000000-0000-4000-8000-000000000002";
 let current=subject,authChanged:()=>void=()=>{},pendingResolve!:(r:Response)=>void,putCount=0,stored={destination:"japan",learningDirection:"zh-ja",revision};
 const delayed=new Promise<Response>(resolve=>{pendingResolve=resolve;});
 const auth={auth:{getSession:async()=>({data:{session:{user:{id:current},access_token:current===subject?"token-a":"token-b"}}}),onAuthStateChange:(listener:()=>void)=>{authChanged=listener;return {data:{subscription:{unsubscribe(){}}}};}}} as never;
 const transport:typeof fetch=async(url,init)=>{const token=new Headers(init?.headers).get("Authorization");const owner=token==="Bearer token-a"?subject:accountB;
  if(init?.method==="PUT"){putCount++;if(putCount===2)return delayed;stored={destination:"australia",learningDirection:"zh-en",revision:newRevision};return Response.json({subject:owner,scope:stored});}
  if(String(url).includes("capability"))return Response.json({subject:owner,allFourReady:true});return Response.json({subject:owner,scope:stored});};
 class FakeBroadcast {onmessage:((e:{data:unknown})=>void)|null=null;constructor(_name:string){}postMessage(_data:unknown){}close(){}}
 const root=createRoot(dom.window.document.getElementById("a")!);
 try{
  Object.assign(globalThis,{window:dom.window,document:dom.window.document,Event:dom.window.Event,CustomEvent:dom.window.CustomEvent,fetch:transport,BroadcastChannel:FakeBroadcast,IS_REACT_ACT_ENVIRONMENT:true});
  await act(async()=>{root.render(<AtlasScopeSettings uiLang="zh-Hant" onAvailable={()=>{}} authClient={auth} request={transport}/>);await flush();await flush();});
  const a=dom.window.document.getElementById("a")!;
  await act(async()=>{(a.querySelectorAll("input")[1] as HTMLInputElement).click();(a.querySelectorAll("input")[3] as HTMLInputElement).click();await flush();});
  await act(async()=>{(a.querySelector("button") as HTMLButtonElement).click();await flush();await flush();});
  assert.equal(putCount,1);assert.equal((a.querySelectorAll("input")[1] as HTMLInputElement).checked,true);assert.equal((a.querySelectorAll("input")[3] as HTMLInputElement).checked,true);
  await act(async()=>{(a.querySelectorAll("input")[0] as HTMLInputElement).click();await flush();});
  await act(async()=>{(a.querySelector("button") as HTMLButtonElement).click();await flush();});assert.equal(putCount,2);
  await act(async()=>{dom.window.dispatchEvent(new dom.window.CustomEvent("tuji:atlas-scope-changed",{detail:{id:"other-save",phase:"pending",origin:"other-editor"}}));await flush();});
  assert.equal(a.querySelectorAll("input").length,0,"another editor must invalidate the in-flight view");
  await act(async()=>{pendingResolve(Response.json({subject,scope:{destination:"japan",learningDirection:"zh-en",revision}}));await flush();});
  assert.equal(a.querySelectorAll("input").length,0,"late response must not resurrect while other save is pending");
  await act(async()=>{dom.window.dispatchEvent(new dom.window.CustomEvent("tuji:atlas-scope-changed",{detail:{id:"other-save",phase:"finished",origin:"other-editor"}}));await flush();await flush();});
  assert.equal((a.querySelectorAll("input")[1] as HTMLInputElement).checked,true,"finished signal reloads server state");
 }finally{await act(async()=>{root.unmount();});Object.assign(globalThis,old);dom.window.close();}
});
