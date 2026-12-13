import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import postgres from "postgres";
import { createExplicitAtlasWordsRoute, readScopedWordsRelease } from "../lib/explicit-atlas-words-route";
import { createExplicitAtlasSearchRoute, readScopedSearchRelease } from "../lib/explicit-atlas-search-route";
import { createExplicitAtlasCategoriesRoute, readScopedCategoriesRelease } from "../lib/explicit-atlas-categories-route";
import { explicitPolicyDigest } from "../lib/explicit-atlas-policy";
import { TOPIC_GATE_PLAN } from "../lib/catalogue/releases";
import { preflightScopedRelease, type ScopedReleaseProposal } from "../lib/catalogue/publish/scoped-release-preflight";
import { readAtlasBaselineCards } from "../lib/data";

const url=process.env.AU_TEST_DATABASE_URL, sha=(s:string)=>createHash("sha256").update(s).digest("hex");
test("scoped categories, words list, detail and search use the same authorized release",{skip:!url},async()=>{
  const address=new URL(url!);assert.ok(["127.0.0.1","localhost","[::1]"].includes(address.hostname));assert.equal(address.pathname,"/tuji_au_test");
  const db=postgres(url!,{max:1}),schema=`scoped_queue_route_${process.pid}_${Date.now()}`;
  const subject="00000000-0000-4000-8000-000000000001",other="00000000-0000-4000-8000-000000000002",rev="10000000-0000-4000-8000-000000000001";
  const prior=process.env.MEMBERSHIP_POLICY;process.env.MEMBERSHIP_POLICY="v2";
  const definitions=["chikuwa","hanpen","konjac","oden","roasted-sweet-potato","steamed-meat-bun","test-bus"].map((id,i)=>({id,en:["bus","car","pen","box","cup","bag","van"][i],ja:["バス","ネコ","イヌ","ソラ","カサ","ハナ","フネ"][i],reading:["ばす","ねこ","いぬ","そら","かさ","はな","ふね"][i]}));
  try {
    await db.unsafe(`CREATE SCHEMA ${schema}`);await db.unsafe(`SET search_path TO ${schema}`);
    await db.unsafe(`CREATE TABLE words(id text PRIMARY KEY,category text,status text,deleted_at timestamptz,part_of_speech text,cefr_level text,also_known_as text[],pronunciation text);
      CREATE TABLE categories(id text PRIMARY KEY,name text,name_zh text,emoji text,description text,description_en text,color text,image_url text,sort_order int);
      CREATE TABLE category_translations(category_id text,language text,name text,description text);
      INSERT INTO categories VALUES
        ('campus','Campus','大學','🏫','校區','University grounds','#223344','https://assets.example.test/campus.webp',0),
        ('transportation','Transport','交通','🚗','交通','Transport','#223344','https://assets.example.test/transit.webp',1);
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
    for (const [index, id] of TOPIC_GATE_PLAN.ids.entries()) {
      if (TOPIC_GATE_PLAN.categories[index] === "campus") {
        await db`INSERT INTO words (id,category,status) VALUES (${id},'campus','published') ON CONFLICT (id) DO NOTHING`;
      }
    }
    const canonical=async<T>(value:T):Promise<T> => (await db`SELECT ${db.json(value as never)}::jsonb AS value`)[0].value as T;
    const asset=(name:string)=>({url:`https://assets.example.test/${name}`,fileSha256:"a".repeat(64),reviewed:true});
    const audio=(s:string)=>Object.fromEntries(["en-US","en-GB","en-AU","ja-JP"].map(locale=>[locale,{...asset(`${locale}-${sha(s)}.mp3`),fileSha256:sha(`${locale}:${s}`),sourceTextSha256:sha(s)}]));
    const catalogue=await canonical({en:Object.fromEntries(definitions.map(w=>[w.id,{terms:w.id==="test-bus"?[w.en,"coach"]:[w.en],status:"published",reviewDestinations:["japan","australia"]}])),ja:Object.fromEntries(definitions.map(w=>[w.id,{terms:[w.ja],status:"published",reviewDestinations:["japan","australia"]}]))});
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
      return {base,candidate,mainline:w.id==="test-bus",practiceMode:w.id==="hanpen"?"text":"image"};
    };
    const learning="zh-en" as const, destination="australia" as const;
    await db`UPDATE user_atlas_scope_settings SET destination=${destination},learning_direction=${learning} WHERE user_id=${subject}::uuid`;
    const entries=[];for(const w of definitions)entries.push(await mkEntry(w,destination,learning));
    const manifest=await canonical({entries,mentionCatalogue:catalogue,reviewedWordIds:definitions.map(w=>w.id)});
    const releaseProposal: ScopedReleaseProposal = {scope:{destination,learning,ui:"zh-Hant"},
      manifest:JSON.parse(JSON.stringify(manifest)),manifestSha256:explicitPolicyDigest(manifest)};
    const requiredWords = definitions.map(word=>word.id);
    assert.equal((await preflightScopedRelease(db,releaseProposal,requiredWords)).validatedWordCount,requiredWords.length);
    await assert.rejects(preflightScopedRelease(db,releaseProposal,[...requiredWords,"missing-word"]),/Required words missing: missing-word/);
    await assert.rejects(preflightScopedRelease(db,{...releaseProposal,manifestSha256:"a".repeat(64)},requiredWords),/digest does not match/);
    const detachedAudio = structuredClone(releaseProposal);
    detachedAudio.manifest.entries[0].candidate.examples[1].audio["en-AU"].sourceTextSha256 = "a".repeat(64);
    detachedAudio.manifestSha256 = explicitPolicyDigest(detachedAudio.manifest);
    await assert.rejects(preflightScopedRelease(db,detachedAudio,requiredWords),/chikuwa: reviewed audio unavailable/);
    const releaseId="20000000-0000-4000-8000-000000000001";
    await db`INSERT INTO atlas_scoped_queue_releases VALUES (${releaseId}::uuid,${destination},${learning},'zh-Hant',${db.json(manifest as never)},${explicitPolicyDigest(manifest)},${"d".repeat(64)},'fixture reviewer',now(),NULL)`;
    let account=subject;
    const handler = createExplicitAtlasWordsRoute({
      enabled: () => true,
      authenticatedSubject: async () => account,
      read: async (_request, scope, verified) => readScopedWordsRelease(db, verified, scope),
    });
    const req=new Request("https://example.test/api/words?regionalProjection=1&destination=australia&learning=zh-en&lang=zh-Hant");
    const list=await handler(req),detail=await handler(req,"chikuwa");assert.equal(list?.status,200,await list?.clone().text());assert.equal(detail?.status,200,await detail?.clone().text());
    assert.equal(list?.headers.get("cache-control"), "no-store");
    assert.equal(detail?.headers.get("cache-control"), "no-store");
    const body=await list!.json(),detailBody=await detail!.json();assert.equal(body.scopeRevision,rev);assert.equal(detailBody.scopeRevision,rev);assert.equal(body.words.length,1);assert.equal(body.words[0].id,"test-bus");assert.equal(detailBody.id,"chikuwa");
    const categories = createExplicitAtlasCategoriesRoute({
      enabled: () => true,
      authenticatedSubject: async () => account,
      read: (owner, scope) => readScopedCategoriesRelease(db, owner, scope),
    });
    const categoryRequest = new Request(req.url.replace("/api/words", "/api/categories"));
    const categoryResponse = await categories(categoryRequest);
    assert.equal(categoryResponse?.status, 200, await categoryResponse?.clone().text());
    assert.equal(categoryResponse?.headers.get("cache-control"), "no-store");
    const categoryData = await categoryResponse!.json();
    assert.equal(categoryData.scopeRevision, rev);
    assert.deepEqual(categoryData.categories.map((row: {id: string; nameZh: string}) =>
      [row.id, row.nameZh]), [["campus", "校園與學生生活"]]);
    assert.deepEqual(categoryData.presets.map((preset: {id: string; categoryIds: string[]}) =>
      [preset.id, preset.categoryIds]), [["student", ["campus"]]]);
    const search = createExplicitAtlasSearchRoute({
      enabled: () => true,
      read: async (_request, scope) => readScopedSearchRelease(db, account, scope),
    });
    const searchFor = (q: string) => {
      const url = new URL(req.url);
      url.pathname = "/api/search";
      url.searchParams.set("q", q);
      return search(new Request(url));
    };
    const alias = await searchFor("ＣＯＡＣＨ");
    assert.equal(alias?.status, 200);
    assert.equal(alias?.headers.get("cache-control"), "no-store");
    assert.deepEqual((await alias!.json()).results.map((word: {id: string}) => word.id), ["test-bus"]);
    const culture = await searchFor("car");
    assert.equal(culture?.status, 200);
    assert.deepEqual((await culture!.json()).results.map((word: {id: string; textPromptOnly?: boolean}) =>
      [word.id, word.textPromptOnly]), [["hanpen", true]]);

    await db.unsafe(`
      ALTER TABLE words ADD COLUMN word text NOT NULL DEFAULT 'old concept',
        ADD COLUMN audio_url text, ADD COLUMN image_url text DEFAULT 'https://assets.example.test/baseline.webp',
        ADD COLUMN chinese_definition text, ADD COLUMN collocations text[] DEFAULT '{}',
        ADD COLUMN note text, ADD COLUMN etymology text, ADD COLUMN forms jsonb;
      ALTER TABLE word_terms ADD COLUMN reading_segments jsonb;
      ALTER TABLE word_definitions ADD COLUMN cefr_level text;
      ALTER TABLE word_relations ADD COLUMN note text;
      CREATE TABLE word_localized_texts(word_id text,field text,language text,value text);
      CREATE TABLE word_media(word_id text,kind text,locale text,url text);
      CREATE TABLE word_examples(id int,word_id text,sentence text,cefr_level text,sort_order int);
      CREATE TABLE word_example_media(example_id int,locale text,url text);
      CREATE TABLE word_example_translations(example_id int,language text,translation text);
      CREATE TABLE word_tags(word_id text,tag_id text);
      CREATE TABLE sentence_spans(sentence_language text,sentence text,text text,base_form text,
        part_of_speech text,reading text,word_id text,version int,sort_order int);
      CREATE TABLE sentence_span_glosses(sentence_language text,sentence text,sort_order int,language text,gloss text);
      INSERT INTO words (id,word,also_known_as,category,status,part_of_speech,pronunciation) VALUES
        ('baseline-seat','bench',ARRAY['station perch'],'transportation','published','noun','bench'),
        ('availability','availability',ARRAY[]::text[],'campus','published','noun','availability'),
        ('unpublished-seat','unpublished bench',ARRAY[]::text[],'transportation','draft','noun','bench');
      INSERT INTO word_terms (word_id,language,term,reading) VALUES
        ('baseline-seat','en','bench',NULL),('baseline-seat','ja','ベンチ','べんち'),
        ('availability','en','availability',NULL),('availability','ja','勤務可能時間','きんむかのうじかん'),
        ('unpublished-seat','en','unpublished bench',NULL);
      INSERT INTO word_definitions (word_id,language,definition,sort_order) VALUES
        ('baseline-seat','zh','月台長椅',0),('baseline-seat','en','a platform seat',0);
      INSERT INTO word_examples VALUES (101,'baseline-seat','I sat on the bench.','A1',0);
      INSERT INTO word_example_translations VALUES (101,'ja','ベンチに座りました。'),(101,'zh','我坐在長椅上。');
      INSERT INTO word_media VALUES ('baseline-seat','audio','en-AU','https://assets.example.test/bench-au.mp3');
      UPDATE words SET also_known_as='{}',pronunciation='' WHERE also_known_as IS NULL;
    `);
    for (const [index,id] of TOPIC_GATE_PLAN.ids.entries()) {
      if (TOPIC_GATE_PLAN.categories[index] === "transportation") {
        await db`INSERT INTO words (id,category,status,also_known_as,pronunciation)
          VALUES (${id},'transportation','published',ARRAY[]::text[],'') ON CONFLICT (id) DO NOTHING`;
      }
    }
    const combined = createExplicitAtlasWordsRoute({
      enabled:() => true, authenticatedSubject:async()=>account,
      read:(_request, scope, subject, wordId) => readScopedWordsRelease(db, subject, scope,
        wordId === undefined ? {kind:"list"} : {kind:"detail",wordId}),
    });
    const listWithBaseline = await combined(req);
    assert.equal(listWithBaseline?.status, 200, await listWithBaseline?.clone().text());
    const combinedWords = (await listWithBaseline!.json()).words;
    assert.equal(combinedWords.filter((word:{id:string})=>word.id==="test-bus").length,1);
    assert(combinedWords.some((word:{id:string})=>word.id==="baseline-seat"));
    assert(!combinedWords.some((word:{id:string})=>["hanpen","unpublished-seat"].includes(word.id)));
    const baselineDetail = await combined(req,"baseline-seat");
    assert.equal(baselineDetail?.status,200,await baselineDetail?.clone().text());
    const unchangedDetail = await baselineDetail!.json();
    assert.equal(unchangedDetail.scopeRevision,rev);
    assert.equal(unchangedDetail.examples[0].target,"I sat on the bench.");
    const combinedCategories=await readScopedCategoriesRelease(db,subject,{destination,learning,ui:"zh-Hant"},true);
    assert(combinedCategories.categories.some(category=>category.id==="transportation"));
    const combinedSearch=createExplicitAtlasSearchRoute({
      enabled:()=>true, read:(_request,scope)=>readScopedSearchRelease(db,account,scope,true),
    });
    const matchingBaseline=await combinedSearch(new Request(categoryRequest.url.replace("/api/categories","/api/search")+"&q=station+perch"));
    assert.equal(matchingBaseline?.status,200,await matchingBaseline?.clone().text());
    assert.deepEqual((await matchingBaseline!.json()).results.map((word:{id:string})=>word.id),["baseline-seat"]);
    for (const destination of ["australia","japan"] as const) for (const learning of ["zh-en","zh-ja"] as const) {
      const cards=await db.begin(tx=>readAtlasBaselineCards(tx,{destination,learning,ui:"ja"},requiredWords));
      const bench=cards.find(({card})=>card.id==="baseline-seat")?.card;
      assert.equal(bench?.word,learning==="zh-en"?"bench":"ベンチ");
      assert.equal(bench?.audioUrls?.["en-AU"] !== undefined,learning==="zh-en"&&destination==="australia");
      const australianOnly=cards.find(({card})=>card.id==="availability")?.card;
      assert.equal(australianOnly?.word,destination==="japan"?undefined:learning==="zh-en"?"availability":"勤務可能時間");
    }
    account=other;assert.equal((await searchFor("coach"))?.status,503);account=subject;
    account=other;assert.equal((await handler(req))?.status,503);account=subject;
    await db`UPDATE user_atlas_scope_settings SET destination='japan' WHERE user_id=${subject}::uuid`;assert.equal((await handler(req))?.status,503);
    await db`UPDATE user_atlas_scope_settings SET destination=${destination} WHERE user_id=${subject}::uuid`;
    await db`UPDATE atlas_scoped_queue_releases SET revoked_at=now() WHERE revision=${releaseId}::uuid`;
    assert.equal((await combined(req,"baseline-seat"))?.status,503);
    assert.equal((await handler(req,"chikuwa"))?.status,503);
    assert.equal((await searchFor("coach"))?.status,503);
    assert.equal((await categories(categoryRequest))?.status,503);
  } finally {process.env.MEMBERSHIP_POLICY=prior;await db.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await db.end();}
});
