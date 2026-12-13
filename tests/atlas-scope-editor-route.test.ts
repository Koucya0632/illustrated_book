import test from "node:test";
import assert from "node:assert/strict";
import {AtlasScopeEditor,type EditorView} from "../lib/atlas-scope-editor";
import {saveAtlasScope} from "../lib/atlas-scope-client";
import {createAtlasScopeSettingsHandlers} from "../lib/atlas-scope-settings-handler";
import {createAtlasCapabilityHandler} from "../lib/atlas-capability-handler";
const subject="00000000-0000-4000-8000-000000000001",revision="10000000-0000-4000-8000-000000000001";
test("editor and actual scope handlers perform first CAS with fixed bearer and reject stale write",async()=>{
 let stored:null|{destination:"japan"|"australia";learningDirection:"zh-ja"|"zh-en";revision:string}=null,view:EditorView|null=null,writes=0;
 const handlers=createAtlasScopeSettingsHandlers({enabled:()=>true,authenticatedUser:async()=>subject,read:async()=>stored,write:async(_id,input)=>{writes++;if(input.expectedRevision!==(stored?.revision??null))return null;stored={destination:input.destination,learningDirection:input.learningDirection,revision};return stored;}});
 const capability=createAtlasCapabilityHandler({enabled:()=>true,authenticatedUser:async()=>subject,allFourReady:async()=>true});
 const original=globalThis.fetch;
 const transport:typeof fetch=async(url,init)=>{const headers=new Headers(init?.headers);assert.equal(headers.get("Authorization"),"Bearer token-a");assert.equal(init?.credentials,"omit");if(String(url).includes("capability"))return capability();if(init?.method==="PUT")return handlers.PUT(new Request("https://example.test/api/users/atlas-scope",init));return handlers.GET();};
 try{globalThis.fetch=transport;
 const editor=new AtlasScopeEditor({session:async()=>({subject,token:"token-a"}),request:transport,save:saveAtlasScope,publish:value=>{view=value;}});
 await editor.load();let current=view as EditorView|null;assert.ok(current);editor.edit(current.ticket,{destination:"australia",learningDirection:"zh-ja"});await editor.save(current.ticket);
 current=view as EditorView|null;assert.equal(current?.revision,revision);assert.equal(writes,1);assert.equal((stored as {destination:string}|null)?.destination,"australia");
 const stale=await handlers.PUT(new Request("https://example.test",{method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify({intendedSubject:subject,expectedRevision:null,destination:"japan",learningDirection:"zh-en"})}));assert.equal(stale.status,409);assert.equal((stored as {destination:string}|null)?.destination,"australia");
 }finally{globalThis.fetch=original;}
});
