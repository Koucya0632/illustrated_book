import assert from "node:assert/strict";
import test from "node:test";
import {AtlasScopeEditor,type EditorView,type Session} from "../lib/atlas-scope-editor";
import {createAtlasCapabilityHandler} from "../lib/atlas-capability-handler";
const a="00000000-0000-4000-8000-000000000001",b="00000000-0000-4000-8000-000000000002",rev="10000000-0000-4000-8000-000000000001",next="10000000-0000-4000-8000-000000000002";
const json=(x:unknown,status=200)=>Response.json(x,{status});
function fixture(){
 let session:Session|null={subject:a,token:"token-a"},view:EditorView|null=null,scope:any=null,cap=true,saveStatus=200,saveBody:unknown=null;
 let delayed:Promise<Response>|null=null, delayedSave:Promise<Response>|null=null;
 const editor=new AtlasScopeEditor({session:async()=>session,publish:v=>{view=v;},request:async(url,init)=>{
  assert.equal(init?.credentials,"omit");assert.equal((init?.headers as Record<string,string>).Authorization,`Bearer ${session?.token}`);
  if(delayed)return delayed;if(String(url).includes("capability"))return cap?json({subject:session?.subject,allFourReady:true}):json({},503);
  return json({subject:session?.subject,scope});},save:async(input,_signal,token)=>{assert.equal(token,"token-a");saveBody=input;if(delayedSave)return delayedSave;return json({subject:a,scope:{destination:input.destination,learningDirection:input.learningDirection,revision:next}},saveStatus);}});
 return {editor,get view(){return view;},setSession:(s:Session|null)=>{session=s;},setScope:(s:unknown)=>{scope=s;},setCap:(v:boolean)=>{cap=v;},setSaveStatus:(v:number)=>{saveStatus=v;},get saveBody(){return saveBody;},setDelayed:(p:Promise<Response>|null)=>{delayed=p;},setDelayedSave:(p:Promise<Response>|null)=>{delayedSave=p;}};
}
test("all four independent combinations save with captured subject and CAS revision",async()=>{
 for(const destination of ["japan","australia"] as const)for(const learningDirection of ["zh-en","zh-ja"] as const){const f=fixture();await f.editor.load();assert.ok(f.view);f.editor.edit(f.view!.ticket,{destination,learningDirection});await f.editor.save(f.view!.ticket);assert.deepEqual(f.saveBody,{destination,learningDirection,intendedSubject:a,expectedRevision:null});assert.equal(f.view?.revision,next);}
 const f=fixture();f.setScope({destination:"japan",learningDirection:"zh-ja",revision:rev});await f.editor.load();f.editor.edit(f.view!.ticket,{destination:"australia",learningDirection:"zh-en"});await f.editor.save(f.view!.ticket);assert.equal((f.saveBody as {expectedRevision:string}).expectedRevision,rev);
});
test("conflict retains draft, unavailable capability stays hidden and no automatic retry",async()=>{
 const f=fixture();f.setCap(false);await f.editor.load();assert.equal(f.view,null);f.setCap(true);await f.editor.load();f.editor.edit(f.view!.ticket,{destination:"japan",learningDirection:"zh-en"});f.setSaveStatus(409);await f.editor.save(f.view!.ticket);const current=f.view as EditorView|null;assert.equal(current?.status,"conflict");assert.deepEqual(current?.selection,{destination:"japan",learningDirection:"zh-en"});
});
test("observed account switch and ABA revoke old tickets and discard delayed response",async()=>{
 const f=fixture();await f.editor.load();const old=f.view!.ticket;f.editor.edit(old,{destination:"japan",learningDirection:"zh-en"});f.setSession({subject:b,token:"token-b"});f.editor.invalidate();f.setSession({subject:a,token:"token-a"});await f.editor.load();await f.editor.save(old);assert.equal(f.saveBody,null);
 let finish!:(r:Response)=>void;const wait=new Promise<Response>(r=>{finish=r;});f.setDelayed(wait);const pending=f.editor.load();await Promise.resolve();f.setSession({subject:b,token:"token-b"});f.editor.invalidate();finish(json({subject:a,allFourReady:true}));await pending;assert.equal(f.view,null);
});
test("server capability returns no-store and cannot assert availability without trusted verifier",async()=>{
 const closed=createAtlasCapabilityHandler({enabled:()=>false,authenticatedUser:async()=>a,allFourReady:async()=>true});assert.equal((await closed()).status,503);
 const absent=createAtlasCapabilityHandler({enabled:()=>true,authenticatedUser:async()=>a,allFourReady:async()=>false});assert.equal((await absent()).status,503);
 const allowed=createAtlasCapabilityHandler({enabled:()=>true,authenticatedUser:async()=>a,allFourReady:async()=>true});const response=await allowed();assert.equal(response.headers.get("Cache-Control"),"no-store");assert.deepEqual(await response.json(),{subject:a,allFourReady:true});
});

test("delayed save is discarded after observed account switch, without retry",async()=>{
 const f=fixture();await f.editor.load();const ticket=f.view!.ticket;f.editor.edit(ticket,{destination:"australia",learningDirection:"zh-ja"});
 let finish!:(r:Response)=>void;const wait=new Promise<Response>(r=>{finish=r;});f.setDelayedSave(wait);const saving=f.editor.save(ticket);await new Promise(resolve=>setTimeout(resolve,0));
 f.setSession({subject:b,token:"token-b"});f.editor.invalidate();finish(json({subject:a,scope:{destination:"australia",learningDirection:"zh-ja",revision:next}}));await saving;assert.equal(f.view,null);
});
test("503 retains current scoped selection without pretending save succeeded",async()=>{
 const f=fixture();f.setScope({destination:"japan",learningDirection:"zh-ja",revision:rev});await f.editor.load();f.editor.edit(f.view!.ticket,{destination:"australia",learningDirection:"zh-en"});f.setSaveStatus(503);await f.editor.save(f.view!.ticket);assert.equal(f.view?.status,"error");assert.equal(f.view?.revision,rev);
});

test("focus revalidation keeps an unchanged draft but revokes changed session, scope or capability",async()=>{
 const f=fixture();f.setScope({destination:"japan",learningDirection:"zh-ja",revision:rev});await f.editor.load();const ticket=f.view!.ticket;
 f.editor.edit(ticket,{destination:"australia",learningDirection:"zh-en"});await f.editor.revalidate();assert.deepEqual(f.view?.selection,{destination:"australia",learningDirection:"zh-en"});
 f.setCap(false);await f.editor.revalidate();assert.equal(f.view,null);
 const g=fixture();g.setScope({destination:"japan",learningDirection:"zh-ja",revision:rev});await g.editor.load();g.setScope({destination:"australia",learningDirection:"zh-en",revision:next});await g.editor.revalidate();assert.equal(g.view,null);
 const h=fixture();await h.editor.load();h.setSession({subject:b,token:"token-b"});await h.editor.revalidate();assert.equal(h.view,null);
});
