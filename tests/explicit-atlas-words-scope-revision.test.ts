import assert from "node:assert/strict";
import test from "node:test";
import postgres from "postgres";
import {createExplicitAtlasWordsRoute, readScopedWordsSnapshot} from "../lib/explicit-atlas-words-route";
const a="00000000-0000-4000-8000-000000000001", b="00000000-0000-4000-8000-000000000002";
const r1="00000000-0000-4000-8000-000000000011", r2="00000000-0000-4000-8000-000000000012";
const req=new Request("https://example.test/api/words?regionalProjection=1&destination=japan&learning=zh-en");
const scope={destination:"japan",learning:"zh-en",ui:"zh-Hant"} as const;
test("words route validates server subject and revision and never uses request revision",async()=>{
 let subject:string|null=a, owner=a, revision:unknown=r1;
 const handler=createExplicitAtlasWordsRoute({enabled:()=>true,authenticatedSubject:async()=>subject,read:async()=>({subjectId:owner,scopeRevision:revision as string,entries:[],approvedPolicySha256:new Set()})});
 const response=await handler(new Request(req.url+"&scopeRevision="+r2));assert.equal(response?.status,200);assert.deepEqual(await response?.json(),{words:[],total:0,scopeRevision:r1});assert.equal(response?.headers.get("Cache-Control"),"no-store");
 owner=b;assert.equal((await handler(req))?.status,503);owner=a;revision=null;assert.equal((await handler(req))?.status,503);revision=r1;subject=null;assert.equal((await handler(req))?.status,401);
});
const url=process.env.AU_TEST_DATABASE_URL;
test("scope revision and reviewed rows share isolated DB snapshot",{skip:!url},async()=>{
 const u=new URL(url!);assert.ok(["127.0.0.1","localhost","[::1]"].includes(u.hostname));assert.equal(u.pathname,"/tuji_au_test");
 const db=postgres(url!,{max:1}),writer=postgres(url!,{max:1}),schema=`p0_words_${process.pid}_${Date.now()}`;
 try{
  await db.unsafe(`CREATE SCHEMA ${schema}`);await db.unsafe(`SET search_path TO ${schema}`);await writer.unsafe(`SET search_path TO ${schema}`);
  await db.unsafe("CREATE TABLE user_atlas_scope_settings(user_id uuid primary key,destination text,learning_direction text,revision uuid); CREATE TABLE reviewed(value text)");
  await db`INSERT INTO user_atlas_scope_settings VALUES (${a}::uuid,'japan','zh-en',${r1}::uuid),(${b}::uuid,'australia','zh-ja',${r2}::uuid)`;await db`INSERT INTO reviewed VALUES ('old')`;
  const captured=await readScopedWordsSnapshot(db,a,scope,async(tx)=>{await writer`UPDATE user_atlas_scope_settings SET revision=${r2}::uuid WHERE user_id=${a}::uuid`;await writer`UPDATE reviewed SET value='new'`;const rows=await tx`SELECT value FROM reviewed`;assert.equal(rows[0].value,'old');return {entries:[],approvedPolicySha256:new Set()};});
  assert.equal(captured.scopeRevision,r1);assert.equal((await readScopedWordsSnapshot(db,a,scope,async()=>({entries:[],approvedPolicySha256:new Set()}))).scopeRevision,r2);
  await assert.rejects(()=>readScopedWordsSnapshot(db,b,scope,async()=>({entries:[],approvedPolicySha256:new Set()})));
  let current=a;
  const handler=createExplicitAtlasWordsRoute({enabled:()=>true,authenticatedSubject:async()=>current,read:async(_request,s,subject)=>readScopedWordsSnapshot(db,subject,s,async()=>({entries:[],approvedPolicySha256:new Set()}))});
  const response=await handler(req);assert.equal(response?.status,200);assert.equal((await response?.json()).scopeRevision,r2);
  current=b;assert.equal((await handler(req))?.status,503);
 }finally{await db.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await db.end();await writer.end();}
});
