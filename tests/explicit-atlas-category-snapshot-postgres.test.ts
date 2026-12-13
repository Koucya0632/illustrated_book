import assert from "node:assert/strict";
import test from "node:test";
import postgres, { type Sql } from "postgres";
import { readCatalogueTopics } from "../lib/catalogue/topics";
import { readAtlasScope } from "../lib/atlas-scope-settings-db";
import { readTestDraftCategorySnapshot, createExplicitAtlasCategoriesRoute } from "../lib/explicit-atlas-categories-route";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const url=process.env.AU_TEST_DATABASE_URL;
test("actual topic and draft scope SQL share one isolated repeatable-read snapshot",{skip:!url},async()=>{
 const parsed=new URL(url!);assert.ok(["127.0.0.1","localhost","[::1]"].includes(parsed.hostname));assert.equal(parsed.pathname,"/tuji_au_test");
 const sql=postgres(url!,{max:1}),writer=postgres(url!,{max:1}),schema=`p0_category_${process.pid}_${Date.now()}`;
 const a="00000000-0000-4000-8000-000000000001",b="00000000-0000-4000-8000-000000000002";
 const rev1="00000000-0000-4000-8000-000000000011",rev2="00000000-0000-4000-8000-000000000012";
 try{
  await sql.unsafe(`CREATE SCHEMA ${schema}`);await sql.unsafe(`SET search_path TO ${schema}`);await writer.unsafe(`SET search_path TO ${schema}`);
  await sql.unsafe(`CREATE TABLE categories(id text primary key,name text not null,name_zh text not null,emoji text not null,description text,description_en text,color text,image_url text,sort_order int not null default 0);
   CREATE TABLE category_translations(category_id text not null,language text not null,name text not null,description text,primary key(category_id,language));
   CREATE TABLE words(id text primary key,category text,status text,deleted_at timestamptz);
   CREATE TABLE user_atlas_scope_settings(user_id uuid primary key,destination text not null,learning_direction text not null,revision uuid not null);`);
  await sql`INSERT INTO categories(id,name,name_zh,emoji,sort_order) VALUES ('fixture-only','old name','舊名稱','🧪',1)`;
  await sql`INSERT INTO category_translations VALUES ('fixture-only','ja','旧名',NULL)`;
  await sql`INSERT INTO user_atlas_scope_settings VALUES (${a}::uuid,'japan','zh-en',${rev1}::uuid),(${b}::uuid,'australia','zh-ja',${rev1}::uuid)`;
  const captured=await sql.begin(async tx=>{
   await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
   const topics=await readCatalogueTopics(tx);
   await writer`UPDATE categories SET name='new name' WHERE id='fixture-only'`;
   await writer`UPDATE category_translations SET name='新名' WHERE category_id='fixture-only' AND language='ja'`;
   await writer`UPDATE user_atlas_scope_settings SET destination='australia',learning_direction='zh-ja',revision=${rev2}::uuid WHERE user_id=${a}::uuid`;
   return {topics,a:await readAtlasScope(tx as unknown as Sql,a),b:await readAtlasScope(tx as unknown as Sql,b)};
  });
  assert.equal(captured.topics[0].name,"old name");assert.equal(captured.topics[0].translations?.ja.name,"旧名");
  assert.deepEqual(captured.a,{destination:"japan",learningDirection:"zh-en",revision:rev1});
  assert.deepEqual(captured.b,{destination:"australia",learningDirection:"zh-ja",revision:rev1});
  const later=await sql.begin(async tx=>{await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;return {topics:await readCatalogueTopics(tx),scope:await readAtlasScope(tx as unknown as Sql,a)};});
  assert.equal(later.topics[0].name,"new name");assert.equal(later.topics[0].translations?.ja.name,"新名");assert.deepEqual(later.scope,{destination:"australia",learningDirection:"zh-ja",revision:rev2});
  assert.equal(await readAtlasScope(sql,"00000000-0000-4000-8000-000000000099"),null);
  // Execute only the isolated draft; approved records and accounts are fake.
  const draftSql=readFileSync(new URL("../../output/atlas-review-20261210/explicit-category-draft/isolated-schema-proposal.sql",import.meta.url),"utf8");
  await sql.unsafe("SET search_path TO public");
  await assert.rejects(()=>sql.unsafe(draftSql),/isolated category test database, user and schema required/);
  await sql.unsafe(`SET search_path TO ${schema}`);
  await sql.unsafe(draftSql);
  const hash=(x:unknown)=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
  const sourceHash=hash(await readCatalogueTopics(sql));
  const payload={categories:[{id:"fixture-only",name:"Synthetic category",nameZh:"測試分類",emoji:"🧪",description:"synthetic",color:"#fff",imageUrl:"https://example.test/category.webp"}],presets:[{id:"student",name:"Student",categoryIds:["fixture-only"],isDefault:true}]};
  for(const [i,destination,learning] of [[1,"japan","zh-en"],[2,"japan","zh-ja"],[3,"australia","zh-en"],[4,"australia","zh-ja"]] as const){
   const revision=`10000000-0000-4000-8000-00000000000${i}`;
   await sql`INSERT INTO atlas_category_revision_draft VALUES (${revision}::uuid,${destination},${learning},'zh-Hant','test-approved',${sourceHash},${"0".repeat(64)},${"a".repeat(64)},${sql.json(payload)})`;
   const [stored]=await sql`SELECT payload FROM atlas_category_revision_draft WHERE revision=${revision}::uuid`;
   await sql`UPDATE atlas_category_revision_draft SET payload_sha256=${hash(stored.payload)} WHERE revision=${revision}::uuid`;
   await sql`INSERT INTO atlas_category_subject_grant_draft VALUES (${a}::uuid,${revision}::uuid,true)`;
   await sql`UPDATE user_atlas_scope_settings SET destination=${destination},learning_direction=${learning} WHERE user_id=${a}::uuid`;
   const handler=createExplicitAtlasCategoriesRoute({enabled:()=>true,authenticatedSubject:async()=>a,read:(subject,scope)=>readTestDraftCategorySnapshot(sql,subject,scope)});
   const req=new Request(`https://example.test/api/categories?regionalProjection=1&destination=${destination}&learning=${learning}`);
   const response=await handler(req);assert.equal(response?.status,200);assert.equal(response?.headers.get("Cache-Control"),"no-store");assert.equal(response?.headers.get("Vercel-CDN-Cache-Control"),"no-store");
   const body=await response!.json();assert.equal(body.categories[0].id,"fixture-only");assert.deepEqual(body.presets[0].categoryIds,["fixture-only"]);
   const other=createExplicitAtlasCategoriesRoute({enabled:()=>true,authenticatedSubject:async()=>b,read:(subject,scope)=>readTestDraftCategorySnapshot(sql,subject,scope)});assert.equal((await other(req))?.status,503);
  }
  const lockedScope={destination:"australia" as const,learning:"zh-ja" as const,ui:"zh-Hant" as const};
  await writer`UPDATE categories SET name='unreviewed name' WHERE id='fixture-only'`;
  await assert.rejects(()=>readTestDraftCategorySnapshot(sql,a,lockedScope),/review unavailable/);
  await writer`UPDATE categories SET name='new name' WHERE id='fixture-only'`;
  await writer`UPDATE atlas_category_revision_draft SET payload=jsonb_set(payload,'{categories,0,name}',to_jsonb('tampered'::text)) WHERE destination='australia' AND learning_direction='zh-ja'`;
  await assert.rejects(()=>readTestDraftCategorySnapshot(sql,a,lockedScope),/review unavailable/);
  // Restore the exact reviewed payload and prove the positive control before
  // testing grant/revision revocation one variable at a time.
  await writer`UPDATE atlas_category_revision_draft SET payload=${writer.json(payload)} WHERE destination='australia' AND learning_direction='zh-ja'`;
  assert.equal((await readTestDraftCategorySnapshot(sql,a,lockedScope)).categories.length,1);
  assert.deepEqual(await readAtlasScope(sql,b),{destination:"australia",learningDirection:"zh-ja",revision:rev1});
  await assert.rejects(()=>readTestDraftCategorySnapshot(sql,b,lockedScope),/review unavailable/);
  await writer`UPDATE atlas_category_subject_grant_draft SET allowed=false WHERE subject_id=${a}::uuid AND revision='10000000-0000-4000-8000-000000000004'::uuid`;
  await assert.rejects(()=>readTestDraftCategorySnapshot(sql,a,lockedScope),/review unavailable/);
  await writer`UPDATE atlas_category_subject_grant_draft SET allowed=true WHERE subject_id=${a}::uuid AND revision='10000000-0000-4000-8000-000000000004'::uuid`;
  assert.equal((await readTestDraftCategorySnapshot(sql,a,lockedScope)).categories.length,1);
  await writer`UPDATE atlas_category_revision_draft SET state='revoked' WHERE destination='australia' AND learning_direction='zh-ja'`;
  await assert.rejects(()=>readTestDraftCategorySnapshot(sql,a,lockedScope),/review unavailable/);

 }finally{await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await sql.end();await writer.end();}
});
