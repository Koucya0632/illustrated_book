import assert from "node:assert/strict";
import test from "node:test";
import { saveAtlasScope } from "../lib/atlas-scope-client";

test("scope save sends pending and completion signals to same and other tab while request is delayed",async()=>{
 const originalWindow=globalThis.window,originalBroadcast=globalThis.BroadcastChannel,originalFetch=globalThis.fetch;
 const same:unknown[]=[],other:unknown[]=[],stored:unknown[]=[];
 const tab=new EventTarget() as EventTarget & {localStorage:{setItem:(key:string,value:string)=>void}};
 tab.localStorage={setItem:(key,value)=>{assert.equal(key,"tuji:atlas-scope-changed");stored.push(JSON.parse(value));}};
 tab.addEventListener("tuji:atlas-scope-changed",event=>same.push((event as CustomEvent).detail));
 class FakeChannel {constructor(public name:string){} postMessage(value:unknown){other.push(value);} close(){} }
 let finish!:(value:Response)=>void;
 try {
  Object.assign(globalThis,{window:tab,BroadcastChannel:FakeChannel,fetch:async(_url:unknown,init:RequestInit)=>{assert.equal(init.method,"PUT");assert.equal(init.cache,"no-store");return new Promise<Response>(resolve=>{finish=resolve;});}});
  const task=saveAtlasScope({intendedSubject:"00000000-0000-4000-8000-000000000001",destination:"australia",learningDirection:"zh-en",expectedRevision:null});
  assert.equal((same[0] as {phase:string}).phase,"pending");assert.deepEqual(other,same);assert.deepEqual(stored,same);
  finish(new Response(null,{status:409}));assert.equal((await task).status,409);
  assert.equal((same[1] as {phase:string}).phase,"finished");assert.equal((same[0] as {id:string}).id,(same[1] as {id:string}).id);assert.deepEqual(other,same);assert.deepEqual(stored,same);
 }finally{Object.assign(globalThis,{window:originalWindow,BroadcastChannel:originalBroadcast,fetch:originalFetch});}
});
