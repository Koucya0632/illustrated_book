import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import postgres from "postgres";
import { createCulturalExtensionRoute, readCulturalSnapshot } from "../lib/explicit-atlas-cultural-route";
import { readScopedChoiceCatalogInTransaction } from "../lib/scoped-study-choice-catalog";
import { explicitPolicyDigest } from "../lib/explicit-atlas-policy";
import { readScopedQueueReleaseInTransaction } from "../lib/scoped-queue-release";

const url=process.env.AU_TEST_DATABASE_URL, sha=(s:string)=>createHash("sha256").update(s).digest("hex");
test("cultural route reads six reviewed words and subject grants from one snapshot",{skip:!url},async()=>{
  const address=new URL(url!);assert.ok(["127.0.0.1","localhost","[::1]"].includes(address.hostname));assert.equal(address.pathname,"/tuji_au_test");
  const db=postgres(url!,{max:1}),schema=`scoped_queue_route_${process.pid}_${Date.now()}`;
  const subject="00000000-0000-4000-8000-000000000001",other="00000000-0000-4000-8000-000000000002",rev="10000000-0000-4000-8000-000000000001";
  const prior=process.env.MEMBERSHIP_POLICY;process.env.MEMBERSHIP_POLICY="v2";
  const definitions=["chikuwa","hanpen","konjac","oden","roasted-sweet-potato","steamed-meat-bun"].map((id,i)=>({id,en:["bus","car","pen","box","cup","bag"][i],ja:["バス","ネコ","イヌ","ソラ","カサ","ハナ"][i],reading:["ばす","ねこ","いぬ","そら","かさ","はな"][i]}));
  try {
    await db.unsafe(`CREATE SCHEMA ${schema}`);await db.unsafe(`SET search_path TO ${schema}`);
    await db.unsafe(`CREATE TABLE words(id text PRIMARY KEY,category text,status text,deleted_at timestamptz,part_of_speech text,cefr_level text,also_known_as text[],pronunciation text);
      CREATE TABLE word_terms(word_id text,language text,term text,pronunciation text,reading text);
      CREATE TABLE word_definitions(word_id text,language text,definition text,sort_order int);
      CREATE TABLE word_relations(source_word_id text,target_word_id text,relation_type text);
      CREATE TABLE user_atlas_scope_settings(user_id uuid PRIMARY KEY,destination text,learning_direction text,revision uuid);
      CREATE TABLE user_entitlements(user_id uuid PRIMARY KEY,tier text,expires_at timestamptz);
      CREATE TABLE user_entitlement_grants(user_id uuid,expires_at timestamptz,revoked_at timestamptz);
      CREATE TABLE user_lifetime_entitlements(user_id uuid,revoked_at timestamptz);
      CREATE TABLE credit_user_policies(user_id uuid,environment text,billing_mode text);
      CREATE TABLE cards(id int PRIMARY KEY,word_id text,card_type text,front text,back text,explanation text,tags text[],deck_key text);
      CREATE TABLE user_cards(user_id uuid,card_id int,status text,interval_days int,next_review_at timestamptz,review_count int,mistake_count int,last_rating text,last_reviewed_at timestamptz);`);
    for(const file of ["20261213_reviewed_practice_cues.sql","20261213_scoped_queue_releases.sql"])await db.unsafe(readFileSync(new URL(`../scripts/migrations/${file}`,import.meta.url),"utf8"));
    await db`INSERT INTO user_atlas_scope_settings VALUES (${subject}::uuid,'japan','zh-en',${rev}::uuid)`;
    for(const [i,w] of definitions.entries()){
      await db`INSERT INTO words VALUES (${w.id},${w.id==="hanpen"?"transportation":"campus"},'published',NULL,'noun','A1',ARRAY[]::text[],'pron')`;
      await db`INSERT INTO word_terms VALUES (${w.id},'en',${w.en},'pron',NULL),(${w.id},'ja',${w.ja},'pron',${w.reading})`;
      await db`INSERT INTO word_definitions VALUES (${w.id},'zh',${`gloss-${i}`},0)`;
      for(const [n,deck] of [[i+1,"image-en"],[i+11,"image-ja"]] as const)await db`INSERT INTO cards VALUES (${n},${w.id},'單字卡','front','back',NULL,ARRAY[]::text[],${deck})`;
    }
    const canonical=async<T>(value:T):Promise<T> => (await db`SELECT ${db.json(value as never)}::jsonb AS value`)[0].value as T;
    const asset=(name:string)=>({url:`https://assets.example.test/${name}`,fileSha256:"a".repeat(64),reviewed:true});
    const audio=(s:string)=>Object.fromEntries(["en-US","en-GB","en-AU","ja-JP"].map(locale=>[locale,{...asset(`${locale}-${sha(s)}.mp3`),fileSha256:sha(`${locale}:${s}`),sourceTextSha256:sha(s)}]));
    const catalogue=await canonical({en:Object.fromEntries(definitions.map(w=>[w.id,{terms:[w.en],status:"published",reviewDestinations:["japan","australia"]}])),ja:Object.fromEntries(definitions.map(w=>[w.id,{terms:[w.ja],status:"published",reviewDestinations:["japan","australia"]}]))});
    const mkEntry=async(w:typeof definitions[number],destination:"japan"|"australia",learning:"zh-en"|"zh-ja")=>{
      const base=await canonical({id:w.id,word:learning==="zh-en"?w.en:w.ja,alsoKnownAs:w.id==="test-bus"?["coach"]:[],chinese:`gloss ${w.id}`,category:w.id==="hanpen"?"transportation":"campus",partOfSpeech:"noun",pronunciation:"pron",targetLanguage:learning==="zh-en"?"en":"ja",status:"published",imageUrl:"https://assets.example.test/base.webp",definitions:[],tags:[],relations:[],examples:[0,1].map(sortOrder=>({en:"old",zh:"舊",translations:{zh:"舊",ja:"旧"},sortOrder}))});
      const makeSpans=async(i:number)=>canonical({en:[{text:w.en,wordId:w.id,glosses:{"zh-Hant":"甲",en:"first",ja:"一"}},{text:" ",glosses:{}},{text:i===0?"nearby":"close",glosses:{"zh-Hant":"乙",en:"second",ja:"二"}}],ja:[{text:w.ja,wordId:w.id,reading:w.reading,glosses:{"zh-Hant":"甲",en:"first",ja:"一"}},{text:i===0?"を":"に",glosses:{}},{text:i===0?"見る":"乗る",reading:i===0?"みる":"のる",glosses:{"zh-Hant":"乙",en:"second",ja:"二"}}]});
      const examples=[];
      for(let i=0;i<2;i++){
        const spans=await makeSpans(i),en=`${w.en} ${i===0?"nearby":"close"}`,ja=`${w.ja}${i===0?"を見る":"に乗る"}`;
        const mentions=Object.fromEntries((["en","ja"] as const).map(language=>[language,{reviewed:true,sourceTextSha256:sha(language==="en"?en:ja),spansSha256:sha(JSON.stringify(spans[language])),reviewSha256:"c".repeat(64),wordIds:[w.id]}]));
        examples.push({en,ja,"zh-Hant":`例句${i}`,sortOrder:i,cefrLevel:i===0?"A1":"B1",spans,audio:audio(learning==="zh-en"?en:ja),mentions});
      }
      const candidate={id:w.id,destination,learning,ui:"zh-Hant",baseSha256:explicitPolicyDigest(base),contentReviewSha256:"b".repeat(64),mentionCatalogueSha256:explicitPolicyDigest(catalogue),image:asset(`${w.id}.webp`),headwordAudio:audio(base.word),headwordGloss:{en:`gloss ${w.id}`,ja:`説明 ${w.id}`,"zh-Hant":`提示 ${w.id}`},explanation:examples[0],definition:{...examples[0]},examples};
      return {base,candidate,mainline:false,practiceMode:w.id==="hanpen"?"text":"image"};
    };
    for(const learning of ["zh-en","zh-ja"] as const){
      await db`UPDATE user_atlas_scope_settings SET destination='australia',learning_direction=${learning} WHERE user_id=${subject}::uuid`;
      const entries=[];for(const w of definitions)entries.push(await mkEntry(w,"australia",learning));
      const manifest=await canonical({entries,mentionCatalogue:catalogue,reviewedWordIds:definitions.map(w=>w.id)});
      const releaseId=learning==="zh-en"?"20000000-0000-4000-8000-000000000001":"20000000-0000-4000-8000-000000000002";
      await db`INSERT INTO atlas_scoped_queue_releases VALUES (${releaseId}::uuid,'australia',${learning},'zh-Hant',${db.json(manifest as never)},${explicitPolicyDigest(manifest)},${"d".repeat(64)},'fixture reviewer',now(),NULL)`;
      let account:string|null=subject;
      const handler=createCulturalExtensionRoute({enabled:()=>true,authenticatedSubject:async()=>account,read:(id,scope)=>readCulturalSnapshot(db,id,scope)});
      const req=new Request(`https://example.test/api/atlas/cultural-extension?regionalProjection=1&destination=australia&learning=${learning}&lang=zh-Hant`);
      await readCulturalSnapshot(db,subject,{destination:"australia",learning,ui:"zh-Hant"});
      const result=await handler(req);assert.equal(result.status,200,await result.clone().text());const body=await result.json();
      assert.equal(body.subject,subject);assert.equal(body.scopeRevision,rev);assert.deepEqual(body.words.map((w:{id:string})=>w.id).sort(),definitions.map(w=>w.id).sort());assert.equal(result.headers.get("Cache-Control"),"no-store");
      account=other;assert.equal((await handler(req)).status,503);account=null;assert.equal((await handler(req)).status,401);account=subject;
      await db`UPDATE user_atlas_scope_settings SET destination='japan' WHERE user_id=${subject}::uuid`;assert.equal((await handler(req)).status,503);
      await db`UPDATE user_atlas_scope_settings SET destination='australia' WHERE user_id=${subject}::uuid`;
      await db`UPDATE atlas_scoped_queue_releases SET revoked_at=now() WHERE revision=${releaseId}::uuid`;assert.equal((await handler(req)).status,503);
    }
  } finally {process.env.MEMBERSHIP_POLICY=prior;await db.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await db.end();}
});
