"use client";
import { saveAtlasScope } from "./atlas-scope-client";
import type { AtlasScopeSettings } from "./atlas-scope-settings";

type Selection=Pick<AtlasScopeSettings,"destination"|"learningDirection">;
type Session={subject:string;token:string};
type EditorView={ticket:number;subject:string;revision:string|null;selection:Selection|null;status:"ready"|"saving"|"conflict"|"error"};
type Deps={session:()=>Promise<Session|null>;request:typeof fetch;save:typeof saveAtlasScope;publish:(view:EditorView|null)=>void};
const uuid=(value:unknown):value is string=>typeof value==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
function selection(value:unknown):value is Selection {if(!value||typeof value!=="object")return false;const v=value as Selection;return ["japan","australia"].includes(v.destination)&&["zh-en","zh-ja"].includes(v.learningDirection);}
const equal=(a:Session|null,b:Session|null)=>!!a&&!!b&&a.subject===b.subject&&a.token===b.token;
export class AtlasScopeEditor {
 private epoch=0;private view:EditorView|null=null;private captured:Session|null=null;
 constructor(private readonly deps:Deps){}
 invalidate(){this.epoch++;this.view=null;this.captured=null;this.deps.publish(null);}
 private isSaving(){return this.view?.status==="saving";}
 private async current(epoch:number,session:Session){
  if(epoch!==this.epoch)return false;
  const same=equal(session,await this.deps.session());
  if(epoch!==this.epoch)return false;
  if(!same)this.invalidate();
  return same;
 }
 async load(){
  this.invalidate();const epoch=this.epoch, session=await this.deps.session();if(!session||!uuid(session.subject)||!session.token||epoch!==this.epoch)return;
  const init:RequestInit={cache:"no-store",credentials:"omit",headers:{Authorization:`Bearer ${session.token}`}};
  try{
   const capability=await this.deps.request("/api/users/atlas-capability",init);if(!capability.ok)return;
   const available=await capability.json();if(available.subject!==session.subject||available.allFourReady!==true||!await this.current(epoch,session))return;
   const response=await this.deps.request("/api/users/atlas-scope",init);if(!response.ok)return;
   const data=await response.json();if(!await this.current(epoch,session)||data.subject!==session.subject)return;
   if(data.scope!==null&&(!selection(data.scope)||!uuid(data.scope.revision)))return;
   this.captured=session;this.view={ticket:epoch,subject:session.subject,revision:data.scope?.revision??null,selection:data.scope?{destination:data.scope.destination,learningDirection:data.scope.learningDirection}:null,status:"ready"};this.deps.publish(this.view);
  }catch{/* hidden until server and session can be verified */}
 }
 /** Recheck without overwriting a live draft when the authoritative binding is
  * unchanged. During a PUT, its own commit may change revision before the
  * response arrives, so revision reconciliation waits for that response. */
 async revalidate(){
  const view=this.view,session=this.captured,epoch=this.epoch;
  if(!view||!session){await this.load();return;}
  const init:RequestInit={cache:"no-store",credentials:"omit",headers:{Authorization:`Bearer ${session.token}`}};
  try{
   if(!await this.current(epoch,session)){if(epoch===this.epoch)this.invalidate();return;}
   const capability=await this.deps.request("/api/users/atlas-capability",init);
   if(!await this.current(epoch,session))return;
   if(!capability.ok){this.invalidate();return;}
   const available=await capability.json();if(!await this.current(epoch,session))return;
   if(available.subject!==session.subject||available.allFourReady!==true){this.invalidate();return;}
   if(this.isSaving())return;
   const response=await this.deps.request("/api/users/atlas-scope",init);
   if(!await this.current(epoch,session))return;
   if(!response.ok){this.invalidate();return;}
   const data=await response.json();if(!await this.current(epoch,session))return;
   if(this.isSaving())return;
   if(data.subject!==session.subject||data.scope!==null&&(!selection(data.scope)||!uuid(data.scope.revision))||
      (data.scope?.revision??null)!==view.revision){this.invalidate();return;}
  }catch{if(epoch===this.epoch)this.invalidate();}
 }
 edit(ticket:number,value:Selection){if(!this.view||this.view.ticket!==ticket||this.view.status==="saving"||!selection(value))return;this.view={...this.view,selection:value,status:"ready"};this.deps.publish(this.view);}
 async save(ticket:number){
  const v=this.view,session=this.captured;if(!v||!session||v.ticket!==ticket||!v.selection||v.status==="saving")return;
  const epoch=this.epoch;if(!await this.current(epoch,session))return;
  this.view={...v,status:"saving"};this.deps.publish(this.view);
  try{
   const response=await this.deps.save({...v.selection,intendedSubject:session.subject,expectedRevision:v.revision},undefined,session.token);
   if(!await this.current(epoch,session))return;
   if(response.status===409){this.view={...v,status:"conflict"};this.deps.publish(this.view);return;}
   if(!response.ok){this.view={...v,status:"error"};this.deps.publish(this.view);return;}
   const data=await response.json();if(!await this.current(epoch,session))return;
   if(data.subject!==session.subject||!selection(data.scope)||!uuid(data.scope.revision)||data.scope.destination!==v.selection.destination||data.scope.learningDirection!==v.selection.learningDirection){this.invalidate();return;}
   this.epoch++;this.view={ticket:this.epoch,subject:session.subject,revision:data.scope.revision,selection:v.selection,status:"ready"};this.deps.publish(this.view);
  }catch{if(await this.current(epoch,session)){this.view={...v,status:"error"};this.deps.publish(this.view);}}
 }
}
export type { EditorView, Selection, Session };
