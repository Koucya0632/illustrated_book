import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import postgres from "postgres";
import { scopedSessionActive as sessionActive, lockScopedSession as lockSession } from "../lib/scoped-session-db";
import { createScopedStudyAnswerRoute } from "../lib/scoped-study-answer-route";
import { createScopedStudyAnswerReceiptRoute } from "../lib/scoped-study-answer-receipt-route";
import { createScopedStudyAnswerRecoveryRoute } from "../lib/scoped-study-answer-recovery-route";
import { signScopedAnswerGrant, verifyScopedAnswerGrant } from "../lib/scoped-answer-token";
import { createScopedStudyStatsRoute } from "../lib/scoped-study-stats-route";
import { createScopedStudyQueueRoute } from "../lib/scoped-study-queue-route";
import { buildScopedChoicePoolInTransaction, readScopedChoiceCatalogInTransaction } from "../lib/scoped-study-choice-catalog";
import { explicitPolicyDigest } from "../lib/explicit-atlas-policy";
import { readScopedQueueReleaseInTransaction } from "../lib/scoped-queue-release";

const sessionId="f0000000-0000-4000-8000-000000000001";
const secret=Buffer.alloc(32, 7).toString("base64url");
const url=process.env.AU_TEST_DATABASE_URL, sha=(s:string)=>createHash("sha256").update(s).digest("hex");
test("real scoped queue handler reads reviewed release and subject data for four combinations",{skip:!url},async()=>{
  const {clearLearningProgressInTransaction} = await import("../lib/users-db");
  const address=new URL(url!);assert.ok(["127.0.0.1","localhost","[::1]"].includes(address.hostname));assert.equal(address.pathname,"/tuji_au_test");
  const db=postgres(url!,{max:1}),writer=postgres(url!,{max:1}),schema=`scoped_queue_route_${process.pid}_${Date.now()}`;
  const subject="00000000-0000-4000-8000-000000000001",other="00000000-0000-4000-8000-000000000002",rev="10000000-0000-4000-8000-000000000001";
  const prior=process.env.MEMBERSHIP_POLICY;process.env.MEMBERSHIP_POLICY="v2";
  const definitions=[{id:"test-bus",en:"bus",ja:"バス",reading:"ばす"},{id:"test-clean",en:"clean",ja:"きれい",reading:"きれい"},{id:"test-blue",en:"blue",ja:"青",reading:"あお"},{id:"test-rail",en:"rail",ja:"レール",reading:"れーる"}];
  try {
    await db.unsafe(`CREATE SCHEMA ${schema}`);await db.unsafe(`SET search_path TO ${schema}`);await writer.unsafe(`SET search_path TO ${schema}`);
    await db.unsafe(`CREATE SCHEMA IF NOT EXISTS auth`);
    await db.unsafe(`CREATE TABLE IF NOT EXISTS auth.users(id uuid PRIMARY KEY)`);
    await db`INSERT INTO auth.users VALUES (${subject}::uuid),(${other}::uuid) ON CONFLICT DO NOTHING`;
    await db.unsafe(`CREATE TABLE IF NOT EXISTS auth.sessions(id uuid PRIMARY KEY,user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,not_after timestamptz)`);
    await db.unsafe(`CREATE TABLE words(id text PRIMARY KEY,category text,status text,deleted_at timestamptz,part_of_speech text,cefr_level text,also_known_as text[],pronunciation text);
      CREATE TABLE word_terms(word_id text,language text,term text,pronunciation text,reading text);
      CREATE TABLE word_definitions(word_id text,language text,definition text,sort_order int);
      CREATE TABLE word_relations(source_word_id text,target_word_id text,relation_type text);
      CREATE TABLE user_entitlements(user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,tier text,expires_at timestamptz);
      CREATE TABLE user_entitlement_grants(user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,expires_at timestamptz,revoked_at timestamptz);
      CREATE TABLE user_lifetime_entitlements(user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,revoked_at timestamptz);
      CREATE TABLE credit_accounts(user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,environment text NOT NULL,PRIMARY KEY(user_id,environment));
      CREATE TABLE credit_user_policies(user_id uuid NOT NULL,environment text NOT NULL,billing_mode text,FOREIGN KEY(user_id,environment) REFERENCES credit_accounts(user_id,environment) ON DELETE CASCADE);
      CREATE TABLE cards(id bigint PRIMARY KEY,word_id text,card_type text,front text,back text,explanation text,tags text[],deck_key text);
      CREATE TABLE user_cards(user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,card_id bigint,status text,interval_days numeric(10,4),next_review_at timestamptz,review_count int,mistake_count int,last_rating text,last_reviewed_at timestamptz,updated_at timestamptz,created_at timestamptz DEFAULT now(),PRIMARY KEY(user_id,card_id));
      CREATE TABLE user_words(user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,word_id text,target_language text,mastery float8,last_reviewed_at timestamptz,review_count int,updated_at timestamptz,PRIMARY KEY(user_id,word_id,target_language));
      CREATE TABLE study_logs(user_id uuid,word_id text,target_language text,activity text CHECK(activity IN ('flashcard','mcq','typing','listening','image_recall','reading')),rating int,is_correct boolean,interval_before numeric(10,4),interval_after numeric(10,4),mastery_before float8,mastery_after float8,metadata jsonb);
      CREATE TABLE user_learned(user_id uuid,word_id text);`);
    await db`INSERT INTO auth.sessions VALUES (${sessionId}::uuid,${subject}::uuid,NULL)`;
    await db`INSERT INTO auth.sessions VALUES ('f0000000-0000-4000-8000-000000000002'::uuid,${subject}::uuid,NULL)`;
    await db.unsafe(readFileSync(new URL("../scripts/drafts/user-atlas-scope-settings.sql",import.meta.url),"utf8"));
    for(const file of ["20261213_reviewed_practice_cues.sql","20261213_scoped_queue_releases.sql"])await db.unsafe(readFileSync(new URL(`../scripts/migrations/${file}`,import.meta.url),"utf8"));
    await db.unsafe(readFileSync(new URL("../docs/drafts/scoped-srs-owner/20261213_scoped_srs_install.sql",import.meta.url),"utf8"));
    await db.unsafe(readFileSync(new URL("../docs/drafts/scoped-srs-owner/20261214_authenticated_delete_fence.sql",import.meta.url),"utf8"));
    await db`INSERT INTO user_atlas_scope_settings VALUES (${subject}::uuid,'japan','zh-en',${rev}::uuid)`;
    for(const [i,w] of definitions.entries()){
      await db`INSERT INTO words VALUES (${w.id},${w.id==="test-rail"?"transportation":"campus"},'published',NULL,'noun','A1',ARRAY[]::text[],'pron')`;
      await db`INSERT INTO word_terms VALUES (${w.id},'en',${w.en},'pron',NULL),(${w.id},'ja',${w.ja},'pron',${w.reading})`;
      await db`INSERT INTO word_definitions VALUES (${w.id},'zh',${`gloss-${i}`},0)`;
      for(const [n,deck] of [[i+1,"image-en"],[i+11,"image-ja"]] as const)await db`INSERT INTO cards VALUES (${n},${w.id},'單字卡','front','back',NULL,ARRAY[]::text[],${deck})`;
    }
    await db.unsafe(`
      ALTER TABLE words ADD COLUMN word text NOT NULL DEFAULT 'baseline',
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
      CREATE TABLE user_word_lists(id uuid PRIMARY KEY,user_id uuid,target_language text,position int,created_at timestamptz DEFAULT now());
      CREATE TABLE user_word_list_items(list_id uuid,word_id text);
      INSERT INTO words (id,word,also_known_as,category,status,part_of_speech,pronunciation) VALUES
        ('baseline-bench','bench',ARRAY['platform seat'],'furniture','published','noun','bench');
      INSERT INTO word_terms (word_id,language,term,reading) VALUES
        ('baseline-bench','en','bench',NULL),('baseline-bench','ja','ベンチ','べんち');
      INSERT INTO word_definitions (word_id,language,definition,sort_order) VALUES
        ('baseline-bench','zh','長椅',0);
      INSERT INTO word_examples VALUES (101,'baseline-bench','I sat on the bench.','A1',0);
      INSERT INTO word_example_translations VALUES (101,'ja','ベンチに座りました。'),(101,'zh','我坐在長椅上。');
      INSERT INTO cards VALUES (101,'baseline-bench','單字卡','front','bench',NULL,ARRAY[]::text[],'image-en'),
        (111,'baseline-bench','單字卡','front','ベンチ',NULL,ARRAY[]::text[],'image-ja');
    `);
    const canonical=async<T>(value:T):Promise<T> => (await db`SELECT ${db.json(value as never)}::jsonb AS value`)[0].value as T;
    const asset=(name:string)=>({url:`https://assets.example.test/${name}`,fileSha256:"a".repeat(64),reviewed:true});
    const audio=(s:string)=>Object.fromEntries(["en-US","en-GB","en-AU","ja-JP"].map(locale=>[locale,{...asset(`${locale}-${sha(s)}.mp3`),fileSha256:sha(`${locale}:${s}`),sourceTextSha256:sha(s)}]));
    const catalogue=await canonical({en:Object.fromEntries(definitions.map(w=>[w.id,{terms:[w.en],status:"published",reviewDestinations:["japan","australia"]}])),ja:Object.fromEntries(definitions.map(w=>[w.id,{terms:[w.ja],status:"published",reviewDestinations:["japan","australia"]}]))});
    const mkEntry=async(w:typeof definitions[number],destination:"japan"|"australia",learning:"zh-en"|"zh-ja")=>{
      const base=await canonical({id:w.id,word:learning==="zh-en"?w.en:w.ja,alsoKnownAs:w.id==="test-bus"?["coach"]:[],chinese:`gloss ${w.id}`,category:w.id==="test-rail"?"transportation":"campus",partOfSpeech:"noun",pronunciation:"pron",targetLanguage:learning==="zh-en"?"en":"ja",status:"published",imageUrl:"https://assets.example.test/base.webp",definitions:[],tags:[],relations:[],examples:[0,1].map(sortOrder=>({en:"old",zh:"舊",translations:{zh:"舊",ja:"旧"},sortOrder}))});
      const makeSpans=async(i:number)=>canonical({en:[{text:w.en,wordId:w.id,glosses:{"zh-Hant":"甲",en:"first",ja:"一"}},{text:" ",glosses:{}},{text:i===0?"nearby":"close",glosses:{"zh-Hant":"乙",en:"second",ja:"二"}}],ja:[{text:w.ja,wordId:w.id,reading:w.reading,glosses:{"zh-Hant":"甲",en:"first",ja:"一"}},{text:i===0?"を":"に",glosses:{}},{text:i===0?"見る":"乗る",reading:i===0?"みる":"のる",glosses:{"zh-Hant":"乙",en:"second",ja:"二"}}]});
      const examples=[];
      for(let i=0;i<2;i++){
        const spans=await makeSpans(i),en=`${w.en} ${i===0?"nearby":"close"}`,ja=`${w.ja}${i===0?"を見る":"に乗る"}`;
        const mentions=Object.fromEntries((["en","ja"] as const).map(language=>[language,{reviewed:true,sourceTextSha256:sha(language==="en"?en:ja),spansSha256:sha(JSON.stringify(spans[language])),reviewSha256:"c".repeat(64),wordIds:[w.id]}]));
        examples.push({en,ja,"zh-Hant":`例句${i}`,sortOrder:i,cefrLevel:i===0?"A1":"B1",spans,audio:audio(learning==="zh-en"?en:ja),mentions});
      }
      const candidate={id:w.id,destination,learning,ui:"zh-Hant",baseSha256:explicitPolicyDigest(base),contentReviewSha256:"b".repeat(64),mentionCatalogueSha256:explicitPolicyDigest(catalogue),image:asset(`${w.id}.webp`),headwordAudio:audio(base.word),headwordGloss:{en:`gloss ${w.id}`,ja:`説明 ${w.id}`,"zh-Hant":`提示 ${w.id}`},explanation:examples[0],definition:{...examples[0]},examples};
      return {base,candidate,mainline:true,practiceMode:w.id==="test-bus"?"text":"image"};
    };
    const handler=createScopedStudyQueueRoute({enabled:()=>true,authenticatedSession:async()=>({subject,sessionId}),sql:()=>db,answerSigningKey:()=>secret,sessionActive});
    await db`INSERT INTO user_entitlements(user_id,tier,expires_at) VALUES (${subject}::uuid,'pro',NULL)`;
    await db`INSERT INTO user_entitlement_grants VALUES (${subject}::uuid,now()+interval '1 day',NULL)`;
    await db`INSERT INTO user_lifetime_entitlements VALUES (${subject}::uuid,NULL)`;
    await db`INSERT INTO credit_accounts VALUES (${subject}::uuid,'production')`;
    await db`INSERT INTO credit_user_policies VALUES (${subject}::uuid,'production','legacy')`;
    let serial=1;
    for(const destination of ["japan","australia"] as const)for(const learning of ["zh-en","zh-ja"] as const){
      await db`UPDATE user_atlas_scope_settings SET destination=${destination},learning_direction=${learning} WHERE user_id=${subject}::uuid`;
      const entries=[];for(const w of definitions)entries.push(await mkEntry(w,destination,learning));
      const manifest=await canonical({entries,mentionCatalogue:catalogue,reviewedWordIds:definitions.map(w=>w.id)});
      const releaseId=`20000000-0000-4000-8000-${String(serial++).padStart(12,"0")}`;
      await db`INSERT INTO atlas_scoped_queue_releases VALUES (${releaseId}::uuid,${destination},${learning},'zh-Hant',${db.json(manifest as never)},${explicitPolicyDigest(manifest)},${"d".repeat(64)},'fixture reviewer',now(),NULL)`;
      const pool=await db.begin(async tx=>{await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;return readScopedChoiceCatalogInTransaction(tx,subject,{destination,learning,revision:rev},definitions.map(w=>({wordId:w.id,category:w.id==="test-rail"?"transportation":"campus",reviewedHeadword:learning==="zh-en"?w.en:w.ja})));});
      const answer=pool.pool.find(p=>p.wordId==="test-bus")!;
      const candidate=manifest.entries.find(e=>e.base.id==="test-bus")!.candidate;
      const cueId=`30000000-0000-4000-8000-${String(serial).padStart(12,"0")}`;
      await db`INSERT INTO atlas_reviewed_practice_cues VALUES (${cueId}::uuid,'test-bus',${destination},${learning},'zh-Hant','synthetic hint',${explicitPolicyDigest(candidate)},${explicitPolicyDigest({label:answer.back,aliases:answer.exclusions??[]})},${pool.sha256},${"e".repeat(64)},'fixture reviewer',now(),NULL)`;
      for(const [index,entry] of manifest.entries.entries()){
        if(entry.base.id==="test-bus")continue;
        const candidateAnswer=pool.pool.find(p=>p.wordId===entry.base.id)!;
        const id=`60000000-0000-4000-8000-${String(serial*10+index).padStart(12,"0")}`;
        await db`INSERT INTO atlas_reviewed_practice_cues VALUES (${id}::uuid,${entry.base.id},${destination},${learning},'zh-Hant','synthetic hint',${explicitPolicyDigest(entry.candidate)},${explicitPolicyDigest({label:candidateAnswer.back,aliases:candidateAnswer.exclusions??[]})},${pool.sha256},${"e".repeat(64)},'fixture reviewer',now(),NULL)`;
      }
      await db.begin(async tx=>{await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;return readScopedQueueReleaseInTransaction(tx,subject,{destination,learning,revision:rev,ui:"zh-Hant"});});
      const req=new Request(`https://example.test/api/study/queue?regionalProjection=1&destination=${destination}&learning=${learning}&textPractice=1&limit=4&mode=new`);
      const response=await handler(req);assert.equal(response?.status,200,await response?.clone().text());
      const body=await response!.json();assert.equal(body.scopeRevision,rev);assert.equal(body.queue.length,4);assert.ok(body.queue.every((v:{reviewedChoicesOnly:boolean;reviewedTextFallbackCue:string})=>v.reviewedChoicesOnly===true && v.reviewedTextFallbackCue==="synthetic hint"));assert.equal(body.queue.find((v:{word:{id:string}})=>v.word.id==="test-bus").word.chinese,"synthetic hint");assert.equal(response!.headers.get("Cache-Control"),"no-store");
      if(destination==="japan" && learning==="zh-en") {
        const deleted="00000000-0000-4000-8000-000000000021", deletedSession="f0000000-0000-4000-8000-000000000021";
        await db`INSERT INTO auth.users VALUES (${deleted}::uuid)`;
        await db`INSERT INTO auth.sessions VALUES (${deletedSession}::uuid,${deleted}::uuid,NULL)`;
        await db`INSERT INTO user_atlas_scope_settings VALUES (${deleted}::uuid,${destination},${learning},${rev}::uuid)`;
        await db`INSERT INTO user_entitlements VALUES (${deleted}::uuid,'pro',NULL)`;
        const deletedQueue=createScopedStudyQueueRoute({enabled:()=>true,authenticatedSession:async()=>({subject:deleted,sessionId:deletedSession}),sql:()=>db,answerSigningKey:()=>secret,sessionActive});
        const queued=await deletedQueue(req);assert.equal(queued?.status,200);
        const queuedBody=await queued!.json(),grant=queuedBody.queue.find((v:{word:{id:string}})=>v.word.id==="test-bus").scopedAnswerGrant;
        const deletedOwner=verifyScopedAnswerGrant(grant,secret).ownerId;assert.ok(deletedOwner);
        let answerLocked!:()=>void,releaseAnswer!:()=>void;
        const locked=new Promise<void>(resolve=>{answerLocked=resolve}),answerGate=new Promise<void>(resolve=>{releaseAnswer=resolve});
        const heldAnswer=createScopedStudyAnswerRoute({enabled:()=>true,authenticatedSession:async()=>({subject:deleted,sessionId:deletedSession}),sql:()=>db,secret:()=>secret,
          lockSession:async(tx,s,id)=>{const ok=await lockSession(tx,s,id);answerLocked();await answerGate;return ok;}});
        const pending=heldAnswer(new Request("https://example.test/api/study/scoped-answer",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({grant,answerId:randomUUID(),rating:"穩定"})}));
        await locked;
        const deleting=writer`DELETE FROM auth.users WHERE id=${deleted}::uuid`.then(value=>value);
        const observer=postgres(url!,{max:1});
        try {
          let waiting=false;for(let n=0;n<100 && !waiting;n++){
            waiting=(await observer`SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='transactionid' AND NOT granted) AS waiting`)[0].waiting;
            if(!waiting)await new Promise(resolve=>setTimeout(resolve,10));
          }
          assert.equal(waiting,true,"account deletion must wait for an in-flight answer");
        } finally {releaseAnswer();}
        assert.equal((await pending).status,200);await deleting;await observer.end();
        for(const table of ["atlas_srs_card_events","atlas_srs_word_events","atlas_srs_reset_events","atlas_scoped_answer_receipts","atlas_scoped_answer_recoveries"]) {
          assert.equal(Number((await db.unsafe(`SELECT count(*)::text AS n FROM ${table} WHERE ${table.startsWith("atlas_srs_")?"owner_id":"subject_id"}=$1::uuid`,[table.startsWith("atlas_srs_")?deletedOwner:deleted]))[0].n),0);
        }
        assert.equal((await db`SELECT 1 FROM user_cards WHERE user_id=${deleted}::uuid`).length,0);
      }
      for(const [category,count] of [["",4],["campus",3],["transportation",1],["campus,transportation",4],["missing",0]] as const){
        const filtered=await handler(new Request(`${req.url}&category=${encodeURIComponent(category)}`));assert.equal(filtered?.status,200);
        assert.equal((await filtered!.json()).queue.length,count);
      }
      assert.equal((await handler(new Request(`${req.url}&decks=${learning==="zh-en"?"image-en":"image-ja"}`)))?.status,200);
      assert.equal((await handler(new Request(`${req.url}&decks=${learning==="zh-en"?"image-ja":"image-en"}`)))?.status,400);
      assert.equal((await handler(new Request(`${req.url}&decks=`)))?.status,200);
      const reviewId=learning==="zh-en"?1:11;
      await db`INSERT INTO user_cards VALUES (${subject}::uuid,${reviewId},'learning',1,now()-interval '1 day',1,0,NULL,NULL,NULL)`;
      const review=await handler(new Request(`https://example.test/api/study/queue?regionalProjection=1&destination=${destination}&learning=${learning}&textPractice=1&limit=4&mode=review`));
      assert.equal(review?.status,200);const reviewBody=await review!.json();assert.equal(reviewBody.queue.length,1);assert.equal(reviewBody.queue[0].state.user_id,subject);
      const reviewOtherTheme=await handler(new Request(`https://example.test/api/study/queue?regionalProjection=1&destination=${destination}&learning=${learning}&textPractice=1&limit=4&mode=review&category=transportation`));
      assert.equal(reviewOtherTheme?.status,200);assert.equal((await reviewOtherTheme!.json()).queue.length,1);
      await db`DELETE FROM user_cards WHERE user_id=${subject}::uuid AND card_id=${reviewId}`;
      const answerId=`a0000000-0000-4000-8000-${String(serial).padStart(12,"0")}`;
      const answerHandler=createScopedStudyAnswerRoute({enabled:()=>true,authenticatedSession:async()=>({subject,sessionId}),sql:()=>db,secret:()=>secret,lockSession});
      const answerReq=(grant:string,id=answerId,rating="穩定")=>new Request("https://example.test/api/study/scoped-answer",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({grant,answerId:id,rating})});
      const session2="f0000000-0000-4000-8000-000000000002";
      const recoveryHandler=createScopedStudyAnswerRecoveryRoute({enabled:()=>true,authenticatedSession:async()=>({subject,sessionId:session2}),sql:()=>writer,secret:()=>secret,lockSession});
      const newSessionAnswer=createScopedStudyAnswerRoute({enabled:()=>true,authenticatedSession:async()=>({subject,sessionId:session2}),sql:()=>db,secret:()=>secret,lockSession});
      const recoveryOther=createScopedStudyAnswerRecoveryRoute({enabled:()=>true,authenticatedSession:async()=>({subject:other,sessionId}),sql:()=>writer,secret:()=>secret,lockSession});
      const mixedQueue = createScopedStudyQueueRoute({enabled:()=>true,includePublishedBaseline:true,
        authenticatedSession:async()=>({subject,sessionId}),sql:()=>db,answerSigningKey:()=>secret,sessionActive});
      const baselineNew = await mixedQueue(new Request(req.url+"&category=furniture"));
      assert.equal(baselineNew?.status,200,await baselineNew?.clone().text());
      assert.deepEqual((await baselineNew!.json()).queue.map((item:{word:{id:string}})=>item.word.id),["baseline-bench"]);
      const ownedList = randomUUID(), otherList = randomUUID();
      const listLanguage = learning==="zh-en" ? "en" : "ja";
      await db`INSERT INTO user_word_lists(id,user_id,target_language,position)
        VALUES (${ownedList}::uuid,${subject}::uuid,${listLanguage},0),
          (${otherList}::uuid,${other}::uuid,${listLanguage},0)`;
      await db`INSERT INTO user_word_list_items VALUES
        (${ownedList}::uuid,'baseline-bench'),(${ownedList}::uuid,'test-bus'),(${otherList}::uuid,'test-bus')`;
      const owned = await mixedQueue(new Request(req.url+"&list="+ownedList+"&category=transportation"));
      assert.equal(owned?.status,200,await owned?.clone().text());
      assert.deepEqual((await owned!.json()).queue.map((item:{word:{id:string}})=>item.word.id),["test-bus","baseline-bench"]);
      assert.equal((await mixedQueue(new Request(req.url+"&list="+otherList)))?.status,404);
      const baselineCardId = learning==="zh-en" ? 101 : 111;
      await db`INSERT INTO user_cards VALUES (${subject}::uuid,${baselineCardId},'學習中',1,now()-interval '1 day',3,0,NULL,NULL,NULL)`;
      const statsRoute = createScopedStudyStatsRoute({enabled:()=>true,sql:()=>db,
        authenticatedSession:async()=>({subject,sessionId}),sessionActive});
      const statsRequest = new Request(`https://example.test/api/study/stats?regionalProjection=1&destination=${destination}&learning=${learning}&category=campus`);
      const studyStats = await statsRoute(statsRequest);
      assert.equal(studyStats?.status,200,await studyStats?.clone().text());
      assert.equal(studyStats!.headers.get("cache-control"),"no-store");
      assert.deepEqual(await studyStats!.json(),{scopeRevision:rev,stats:{
        total:3,seen:0,due:1,new:3,todayNew:0,byStatus:[],
      }});
      const mixedReview = await mixedQueue(new Request(req.url.replace("mode=new","mode=review")));
      assert.equal(mixedReview?.status,200,await mixedReview?.clone().text());
      const [baselineItem] = (await mixedReview!.json()).queue;
      assert.equal(baselineItem.card.id,baselineCardId);
      assert.equal(baselineItem.state.review_count,3);
      assert.equal(baselineItem.word.word,learning==="zh-en"?"bench":"ベンチ");
      assert.equal(baselineItem.examples[0].sentence,learning==="zh-en"?"I sat on the bench.":"ベンチに座りました。");
      const baselineClaims = verifyScopedAnswerGrant(baselineItem.scopedAnswerGrant,secret);
      assert.match(baselineClaims.baselineWordSha256 ?? "",/^[a-f0-9]{64}$/);
      const baselineAnswerId=randomUUID();
      const isolatedRecovery=await recoveryHandler(answerReq(baselineItem.scopedAnswerGrant,baselineAnswerId));
      assert.equal(isolatedRecovery.status,200,await isolatedRecovery.clone().text());
      const restored=await isolatedRecovery.json();
      assert.equal(restored.kind,"grant");
      assert.equal((await newSessionAnswer(answerReq(restored.grant,baselineAnswerId))).status,200);
      assert.equal((await db`SELECT review_count FROM user_cards WHERE user_id=${subject}::uuid AND card_id=${baselineCardId}`)[0].review_count,4);
      const baselineReceipt=await recoveryHandler(answerReq(baselineItem.scopedAnswerGrant,baselineAnswerId));
      assert.equal((await baselineReceipt.json()).kind,"receipt");
      await db`UPDATE user_cards SET next_review_at=now()-interval '1 day' WHERE user_id=${subject}::uuid AND card_id=${baselineCardId}`;
      const beforeWithdrawal=await mixedQueue(new Request(req.url.replace("mode=new","mode=review")));
      assert.equal(beforeWithdrawal?.status,200);
      const heldBaseline=(await beforeWithdrawal!.json()).queue.find((item:{word:{id:string}})=>item.word.id==="baseline-bench");
      await db`UPDATE words SET deleted_at=now() WHERE id='baseline-bench'`;
      const displaced=await recoveryHandler(answerReq(heldBaseline.scopedAnswerGrant,randomUUID()));
      assert.equal(displaced.status,409);
      assert.equal((await displaced.json()).reason,"authorization_changed");
      const noLongerAvailable=await mixedQueue(new Request(req.url+"&category=furniture"));
      assert.equal(noLongerAvailable?.status,200);
      assert.deepEqual((await noLongerAvailable!.json()).queue,[]);
      await db`UPDATE words SET deleted_at=NULL WHERE id='baseline-bench'`;
      const clean=body.queue.find((v:{word:{id:string}})=>v.word.id==="test-clean"), cleanId=`d0000000-0000-4000-8000-${String(serial).padStart(12,"0")}`;
      assert.equal((await recoveryOther(answerReq(clean.scopedAnswerGrant,cleanId))).status,403);
      const rotation=await recoveryHandler(answerReq(clean.scopedAnswerGrant,cleanId));assert.equal(rotation.status,200);
      const rotated=await rotation.json();assert.equal(rotated.kind,"grant");
      const again=await recoveryHandler(answerReq(clean.scopedAnswerGrant,cleanId));assert.deepEqual(await again.json(),rotated);
      assert.equal((await recoveryHandler(answerReq(clean.scopedAnswerGrant,cleanId,"困難"))).status,503);
      assert.equal((await answerHandler(answerReq(clean.scopedAnswerGrant,cleanId))).status,503,"old grant must be superseded");
      assert.equal((await newSessionAnswer(answerReq(rotated.grant,cleanId,"困難"))).status,503,"rotated grant cannot change rating");
      const committed=await newSessionAnswer(answerReq(rotated.grant,cleanId));assert.equal(committed.status,200);
      const recoveryReceipt=await recoveryHandler(answerReq(clean.scopedAnswerGrant,cleanId));assert.equal((await recoveryReceipt.json()).kind,"receipt");
      const originalReceipt=createScopedStudyAnswerReceiptRoute({enabled:()=>true,authenticatedSession:async()=>({subject,sessionId:session2}),sql:()=>db,secret:()=>secret,lockSession});
      assert.equal((await originalReceipt(answerReq(clean.scopedAnswerGrant,cleanId))).status,200);
      const cleanCard=learning==="zh-en"?2:12;
      assert.equal(Number((await db`SELECT review_count FROM user_cards WHERE user_id=${subject}::uuid AND card_id=${cleanCard}`)[0].review_count),1);
      await db`DELETE FROM user_cards WHERE user_id=${subject}::uuid AND card_id=${cleanCard}`;
      await db`DELETE FROM user_words WHERE user_id=${subject}::uuid AND word_id='test-clean'`;
      const blue=body.queue.find((v:{word:{id:string}})=>v.word.id==="test-blue"), blueId=`e0000000-0000-4000-8001-${String(serial).padStart(12,"0")}`;
      const [oldConcurrent,recoveryConcurrent]=await Promise.all([answerHandler(answerReq(blue.scopedAnswerGrant,blueId)),recoveryHandler(answerReq(blue.scopedAnswerGrant,blueId))]);
      const recoverySettled=recoveryConcurrent.status===503 ? await recoveryHandler(answerReq(blue.scopedAnswerGrant,blueId)) : recoveryConcurrent;
      assert.equal(recoverySettled.status,200);const recoveryResult=await recoverySettled.json();
      if(recoveryResult.kind==="grant") { assert.equal(oldConcurrent.status,503);assert.equal((await newSessionAnswer(answerReq(recoveryResult.grant,blueId))).status,200); }
      else {assert.equal(recoveryResult.kind,"receipt");assert.equal(oldConcurrent.status,200);}
      const blueCard=learning==="zh-en"?3:13;
      assert.equal(Number((await db`SELECT review_count FROM user_cards WHERE user_id=${subject}::uuid AND card_id=${blueCard}`)[0].review_count),1);
      await db`DELETE FROM user_cards WHERE user_id=${subject}::uuid AND card_id=${blueCard}`;
      await db`DELETE FROM user_words WHERE user_id=${subject}::uuid AND word_id='test-blue'`;
      const oldFirstQueue=await handler(req);assert.equal(oldFirstQueue?.status,200);
      const oldFirstBody=await oldFirstQueue!.json();
      const oldFirstGrant=oldFirstBody.queue.find((v:{word:{id:string}})=>v.word.id==="test-blue").scopedAnswerGrant;
      const oldFirstId=`f0000000-0000-4000-8001-${String(serial).padStart(12,"0")}`;
      assert.equal((await answerHandler(answerReq(oldFirstGrant,oldFirstId))).status,200);
      const oldFirstRecovery=await recoveryHandler(answerReq(oldFirstGrant,oldFirstId));assert.equal((await oldFirstRecovery.json()).kind,"receipt");
      const futureRecovery=createScopedStudyAnswerRecoveryRoute({enabled:()=>true,authenticatedSession:async()=>({subject,sessionId:session2}),sql:()=>writer,secret:()=>secret,lockSession,now:()=>Date.now()+8*86400000});
      assert.equal((await (await futureRecovery(answerReq(oldFirstGrant,oldFirstId))).json()).kind,"receipt","committed receipt wins even after expiry");
      assert.equal(Number((await db`SELECT review_count FROM user_cards WHERE user_id=${subject}::uuid AND card_id=${blueCard}`)[0].review_count),1);
      await db`DELETE FROM user_cards WHERE user_id=${subject}::uuid AND card_id=${blueCard}`;
      await db`DELETE FROM user_words WHERE user_id=${subject}::uuid AND word_id='test-blue'`;
      const expiredQueue=await handler(req);assert.equal(expiredQueue?.status,200);
      const expiredBody=await expiredQueue!.json(),expiredSource=expiredBody.queue.find((v:{word:{id:string}})=>v.word.id==="test-blue").scopedAnswerGrant;
      const expiredClaims=verifyScopedAnswerGrant(expiredSource,secret);
      const expiredGrant=signScopedAnswerGrant({...expiredClaims,grantId:randomUUID(),expiresAt:Date.now()-1000},secret);
      const expiredId=randomUUID();
      const expiredRecovery=await recoveryHandler(answerReq(expiredGrant,expiredId));assert.equal(expiredRecovery.status,200);
      const expiredResult=await expiredRecovery.json();assert.equal(expiredResult.kind,"grant");
      assert.equal((await newSessionAnswer(answerReq(expiredResult.grant,expiredId))).status,200,"expired unchanged progress can be reauthorized");
      await db`DELETE FROM user_cards WHERE user_id=${subject}::uuid AND card_id=${blueCard}`;
      await db`DELETE FROM user_words WHERE user_id=${subject}::uuid AND word_id='test-blue'`;
      const abaQueue=await handler(req);assert.equal(abaQueue?.status,200);
      const abaBody=await abaQueue!.json(),abaSource=abaBody.queue.find((v:{word:{id:string}})=>v.word.id==="test-blue").scopedAnswerGrant;
      const abaClaims=verifyScopedAnswerGrant(abaSource,secret),abaGrant=signScopedAnswerGrant({...abaClaims,grantId:randomUUID(),expiresAt:Date.now()-1000},secret);
      const {ownerId: _ownerId,cardEvents: _cardEvents,wordEvents: _wordEvents,resetEvents: _resetEvents,...legacyClaims}=abaClaims;
      const legacyGrant=signScopedAnswerGrant({...legacyClaims,grantId:randomUUID(),expiresAt:Date.now()-1000},secret);
      const legacyResult=await recoveryHandler(answerReq(legacyGrant,randomUUID()));assert.equal(legacyResult.status,409);assert.equal((await legacyResult.json()).reason,"generation_unavailable");
      await db`INSERT INTO user_cards VALUES (${subject}::uuid,${blueCard},'學習中',1,now(),1,0,NULL,NULL,NULL)`;
      await db`DELETE FROM user_cards WHERE user_id=${subject}::uuid AND card_id=${blueCard}`;
      const abaResult=await recoveryHandler(answerReq(abaGrant,randomUUID()));assert.equal(abaResult.status,409);assert.equal((await abaResult.json()).reason,"progress_changed");
      const masteryQueue=await handler(req);assert.equal(masteryQueue?.status,200);
      const masteryBody=await masteryQueue!.json(),masterySource=masteryBody.queue.find((v:{word:{id:string}})=>v.word.id==="test-blue").scopedAnswerGrant;
      const masteryClaims=verifyScopedAnswerGrant(masterySource,secret),masteryGrant=signScopedAnswerGrant({...masteryClaims,grantId:randomUUID(),expiresAt:Date.now()-1000},secret);
      const targetLanguage=learning==="zh-ja"?"ja":"en";
      await db`INSERT INTO user_words VALUES (${subject}::uuid,'test-blue',${targetLanguage},50,now(),1,now())`;
      await db`DELETE FROM user_words WHERE user_id=${subject}::uuid AND word_id='test-blue' AND target_language=${targetLanguage}`;
      const masteryResult=await recoveryHandler(answerReq(masteryGrant,randomUUID()));assert.equal(masteryResult.status,409);assert.equal((await masteryResult.json()).reason,"progress_changed");
      await db.begin(async tx=>clearLearningProgressInTransaction(tx,subject));
      assert.equal(Number((await db`SELECT count(*)::int AS n FROM user_cards WHERE user_id=${subject}::uuid`)[0].n),0);
      assert.equal(Number((await db`SELECT count(*)::int AS n FROM user_words WHERE user_id=${subject}::uuid`)[0].n),0);
      const resetQueue=await handler(req);assert.equal(resetQueue?.status,200);
      const resetBody=await resetQueue!.json(),resetSource=resetBody.queue.find((v:{word:{id:string}})=>v.word.id==="test-blue").scopedAnswerGrant;
      const resetClaims=verifyScopedAnswerGrant(resetSource,secret),resetGrant=signScopedAnswerGrant({...resetClaims,grantId:randomUUID(),expiresAt:Date.now()-1000},secret);
      await db.begin(async tx=>clearLearningProgressInTransaction(tx,subject));
      const resetResult=await recoveryHandler(answerReq(resetGrant,randomUUID()));assert.equal(resetResult.status,409);assert.equal((await resetResult.json()).reason,"progress_changed");
      const refreshed=await handler(req);assert.equal(refreshed?.status,200);
      const refreshedBody=await refreshed!.json();
      let item=refreshedBody.queue.find((v:{word:{id:string}})=>v.word.id==="test-bus");
      let policyReady!:()=>void,policyRelease!:()=>void;
      const policyHeld=new Promise<void>(r=>{policyReady=r}),policyGate=new Promise<void>(r=>{policyRelease=r});
      const policyWriter=writer.begin(async tx=>{await tx`SELECT 1 FROM credit_user_policies WHERE user_id=${subject}::uuid FOR UPDATE`;policyReady();await policyGate;await tx`SELECT id FROM auth.users WHERE id=${subject}::uuid FOR UPDATE NOWAIT`;});
      await policyHeld;
      try {assert.equal((await answerHandler(answerReq(item.scopedAnswerGrant,randomUUID()))).status,503,"locked credit policy must roll back without waiting");}
      finally {policyRelease();await policyWriter;}
      for(const table of ["user_entitlements","user_entitlement_grants","user_lifetime_entitlements","credit_accounts"]) {
        let ready!:()=>void,release!:()=>void;
        const held=new Promise<void>(r=>{ready=r}),gate=new Promise<void>(r=>{release=r});
        const writerTx=writer.begin(async tx=>{await tx.unsafe(`SELECT 1 FROM ${table} WHERE user_id=$1::uuid FOR UPDATE`,[subject]);ready();await gate;await tx`SELECT id FROM auth.users WHERE id=${subject}::uuid FOR UPDATE NOWAIT`;});
        await held;
        try {assert.equal((await answerHandler(answerReq(item.scopedAnswerGrant,randomUUID()))).status,503,`${table} conflict must fail without waiting`);}
        finally {release();await writerTx;}
      }
      if(destination==="japan" && learning==="zh-en") {
        // Duplicate a valid FK on one relation while removing another; a
        // total count of four must not be mistaken for four covered tables.
        await db`ALTER TABLE user_entitlements ADD CONSTRAINT duplicate_parent_fk FOREIGN KEY(user_id) REFERENCES auth.users(id) ON DELETE CASCADE`;
        await db`ALTER TABLE user_entitlement_grants DROP CONSTRAINT user_entitlement_grants_user_id_fkey`;
        try {assert.equal((await answerHandler(answerReq(item.scopedAnswerGrant,randomUUID()))).status,503,"duplicate FK on one table cannot substitute for a missing table FK");}
        finally {
          await db`ALTER TABLE user_entitlement_grants ADD CONSTRAINT user_entitlement_grants_user_id_fkey FOREIGN KEY(user_id) REFERENCES auth.users(id) ON DELETE CASCADE`;
          await db`ALTER TABLE user_entitlements DROP CONSTRAINT duplicate_parent_fk`;
        }
        await db`ALTER TABLE user_entitlement_grants DROP CONSTRAINT user_entitlement_grants_user_id_fkey`;
        await db`ALTER TABLE user_entitlement_grants ADD CONSTRAINT user_entitlement_grants_user_id_fkey FOREIGN KEY(user_id) REFERENCES auth.users(id)`;
        try {assert.equal((await answerHandler(answerReq(item.scopedAnswerGrant,randomUUID()))).status,503,"unexpected parent deletion behavior must fail closed");}
        finally {
          await db`ALTER TABLE user_entitlement_grants DROP CONSTRAINT user_entitlement_grants_user_id_fkey`;
          await db`ALTER TABLE user_entitlement_grants ADD CONSTRAINT user_entitlement_grants_user_id_fkey FOREIGN KEY(user_id) REFERENCES auth.users(id) ON DELETE CASCADE`;
        }
        await db`ALTER TABLE credit_user_policies DISABLE TRIGGER ALL`;
        try {assert.equal((await answerHandler(answerReq(item.scopedAnswerGrant,randomUUID()))).status,503,"disabled policy FK must fail closed");}
        finally {await db`ALTER TABLE credit_user_policies ENABLE TRIGGER ALL`;}
        await db`ALTER TABLE credit_user_policies RENAME TO unavailable_credit_policies`;
        try {assert.equal((await answerHandler(answerReq(item.scopedAnswerGrant,randomUUID()))).status,503,"missing optional policy table must fail closed");}
        finally {await db`ALTER TABLE unavailable_credit_policies RENAME TO credit_user_policies`;}
        await db`DELETE FROM credit_user_policies WHERE user_id=${subject}::uuid`;
        let answerReady!:()=>void,answerRelease!:()=>void;
        const answerHeld=new Promise<void>(r=>{answerReady=r}),answerGate=new Promise<void>(r=>{answerRelease=r});
        const heldHandler=createScopedStudyAnswerRoute({enabled:()=>true,authenticatedSession:async()=>({subject,sessionId}),sql:()=>db,secret:()=>secret,
          lockSession:async(tx,s,id)=>{const valid=await lockSession(tx,s,id);answerReady();await answerGate;return valid;}});
        const heldAnswer=heldHandler(answerReq(item.scopedAnswerGrant,randomUUID()));await answerHeld;
        const insert=writer`INSERT INTO credit_user_policies VALUES (${subject}::uuid,'production','legacy')`.then(x=>x);
        const observer=postgres(url!,{max:1});
        try {
          let waiting=false;for(let n=0;n<100 && !waiting;n++){
            waiting=(await observer`SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='transactionid' AND NOT granted) AS waiting`)[0].waiting;
            if(!waiting)await new Promise(r=>setTimeout(r,10));
          }
          assert.equal(waiting,true,"new credit policy must wait for locked account parent");
        } finally {answerRelease();}
        assert.equal((await heldAnswer).status,200);await insert;await observer.end();
        await db.begin(async tx=>clearLearningProgressInTransaction(tx,subject));
        const q=await handler(req);assert.equal(q?.status,200);
        item=(await q!.json()).queue.find((v:{word:{id:string}})=>v.word.id==="test-bus");
      }
      // Existing-row legacy update has no fresh FK parent lock. Its later
      // account lock must not deadlock against scoped answer holding parent.
      await db`INSERT INTO user_cards VALUES (${subject}::uuid,${reviewId},'學習中',1,now(),1,0,NULL,NULL,NULL)`;
      const existingQueue=await handler(new Request(req.url.replace('mode=new','mode=review')));assert.equal(existingQueue?.status,200);
      const existingBody=await existingQueue!.json(),existingGrant=existingBody.queue.find((v:{word:{id:string}})=>v.word.id==="test-bus").scopedAnswerGrant;
      let existingReady!:()=>void,existingRelease!:()=>void;
      const existingHeld=new Promise<void>(r=>{existingReady=r}),existingGate=new Promise<void>(r=>{existingRelease=r});
      const legacyReverse=writer.begin(async tx=>{await tx`SELECT 1 FROM user_cards WHERE user_id=${subject}::uuid AND card_id=${reviewId} FOR UPDATE`;existingReady();await existingGate;await tx`SELECT id FROM auth.users WHERE id=${subject}::uuid FOR UPDATE NOWAIT`;});
      await existingHeld;
      try {assert.equal((await answerHandler(answerReq(existingGrant,randomUUID()))).status,503,"existing legacy row must reject without waiting");}
      finally {existingRelease();await legacyReverse;}
      await db`DELETE FROM user_cards WHERE user_id=${subject}::uuid AND card_id=${reviewId}`;
      const afterExisting=await handler(req);assert.equal(afterExisting?.status,200);
      item=(await afterExisting!.json()).queue.find((v:{word:{id:string}})=>v.word.id==="test-bus");
      let oldWriteReady!:()=>void,releaseOldWrite!:()=>void;
      const oldReady=new Promise<void>(resolve=>{oldWriteReady=resolve}),oldGate=new Promise<void>(resolve=>{releaseOldWrite=resolve});
      const oldWrite=writer.begin(async tx=>{await tx`INSERT INTO user_cards VALUES (${subject}::uuid,${reviewId},'學習中',1,now(),1,0,NULL,NULL,NULL)`;oldWriteReady();await oldGate;});
      await oldReady;
      const racedOldAnswer=answerHandler(answerReq(item.scopedAnswerGrant,randomUUID()));
      try {
        assert.equal((await racedOldAnswer).status,503,"legacy insert's parent lock must reject the scoped answer without waiting");
      } finally {releaseOldWrite();await oldWrite;}
      assert.equal((await answerHandler(answerReq(item.scopedAnswerGrant,randomUUID()))).status,503,"committed legacy write invalidates the grant");
      assert.equal(Number((await db`SELECT review_count FROM user_cards WHERE user_id=${subject}::uuid AND card_id=${reviewId}`)[0].review_count),1);
      await db`DELETE FROM user_cards WHERE user_id=${subject}::uuid AND card_id=${reviewId}`;
      const afterRace=await handler(req);assert.equal(afterRace?.status,200);
      const afterRaceBody=await afterRace!.json();item=afterRaceBody.queue.find((v:{word:{id:string}})=>v.word.id==="test-bus");
      let masteryReady!:()=>void,releaseMastery!:()=>void;
      const readyMastery=new Promise<void>(resolve=>{masteryReady=resolve}),masteryGate=new Promise<void>(resolve=>{releaseMastery=resolve});
      const legacyMastery=writer.begin(async tx=>{await tx`INSERT INTO user_words VALUES (${subject}::uuid,'test-bus',${targetLanguage},50,now(),1,now())`;masteryReady();await masteryGate;});
      await readyMastery;
      const racedMastery=answerHandler(answerReq(item.scopedAnswerGrant,randomUUID()));
      try {
        assert.equal((await racedMastery).status,503,"legacy insert's parent lock rejects the scoped answer without waiting");
      } finally {releaseMastery();await legacyMastery;}
      assert.equal((await answerHandler(answerReq(item.scopedAnswerGrant,randomUUID()))).status,503,"late legacy mastery invalidates the grant");
      assert.equal((await db`SELECT 1 FROM user_cards WHERE user_id=${subject}::uuid AND card_id=${reviewId}`).length,0,"card write rolls back on mastery conflict");
      await db`DELETE FROM user_words WHERE user_id=${subject}::uuid AND word_id='test-bus' AND target_language=${targetLanguage}`;
      const afterMastery=await handler(req);assert.equal(afterMastery?.status,200);
      const afterMasteryBody=await afterMastery!.json();item=afterMasteryBody.queue.find((v:{word:{id:string}})=>v.word.id==="test-bus");
      const duplicateFetch=await handler(req);assert.equal(duplicateFetch?.status,200);
      const duplicateBody=await duplicateFetch!.json(),duplicateGrant=duplicateBody.queue.find((v:{word:{id:string}})=>v.word.id==="test-bus").scopedAnswerGrant;
      const crossAccount=createScopedStudyAnswerRoute({enabled:()=>true,authenticatedSession:async()=>({subject:other,sessionId}),sql:()=>db,secret:()=>secret,lockSession});
      assert.equal((await crossAccount(answerReq(item.scopedAnswerGrant))).status,403);
      const otherSession=createScopedStudyAnswerRoute({enabled:()=>true,authenticatedSession:async()=>({subject,sessionId:"f0000000-0000-4000-8000-000000000002"}),sql:()=>db,secret:()=>secret,lockSession});
      assert.equal((await otherSession(answerReq(item.scopedAnswerGrant))).status,403, "a later login cannot use the old session's grant");
      const revokedSession=createScopedStudyAnswerRoute({enabled:()=>true,authenticatedSession:async()=>({subject,sessionId}),sql:()=>db,secret:()=>secret,lockSession:async()=>false});
      assert.equal((await revokedSession(answerReq(item.scopedAnswerGrant))).status,503);
      await db`UPDATE auth.sessions SET not_after=now()-interval '1 second' WHERE id=${sessionId}::uuid`;
      assert.equal((await answerHandler(answerReq(item.scopedAnswerGrant))).status,503);
      await db`UPDATE auth.sessions SET not_after=NULL WHERE id=${sessionId}::uuid`;
      assert.equal((await answerHandler(answerReq(item.scopedAnswerGrant+"x"))).status,403);
      await db`CREATE OR REPLACE FUNCTION reject_synthetic_log() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic failure'; END $$`;
      await db`CREATE TRIGGER reject_synthetic_log BEFORE INSERT ON study_logs FOR EACH ROW EXECUTE FUNCTION reject_synthetic_log()`;
      const eventsBeforeFailure=Number((await db`SELECT count(*)::text AS n FROM atlas_srs_card_events WHERE owner_id=(SELECT owner_id FROM atlas_srs_owners WHERE user_id=${subject}::uuid) AND card_id=${reviewId}`)[0].n);
      assert.equal((await answerHandler(answerReq(item.scopedAnswerGrant))).status,503);
      assert.equal((await db`SELECT 1 FROM user_cards WHERE user_id=${subject}::uuid AND card_id=${reviewId}`).length,0);
      assert.equal((await db`SELECT 1 FROM atlas_scoped_answer_receipts WHERE subject_id=${subject}::uuid AND answer_id=${answerId}::uuid`).length,0);
      assert.equal(Number((await db`SELECT count(*)::text AS n FROM atlas_srs_card_events WHERE owner_id=(SELECT owner_id FROM atlas_srs_owners WHERE user_id=${subject}::uuid) AND card_id=${reviewId}`)[0].n),eventsBeforeFailure);
      await db`DROP TRIGGER reject_synthetic_log ON study_logs`;
      const parallelHandler=createScopedStudyAnswerRoute({enabled:()=>true,authenticatedSession:async()=>({subject,sessionId}),sql:()=>writer,secret:()=>secret,lockSession});
      const concurrent=await Promise.all([answerHandler(answerReq(item.scopedAnswerGrant)),parallelHandler(answerReq(item.scopedAnswerGrant))]);
      assert.ok(concurrent.some(r=>r.status===200));
      assert.ok(concurrent.every(r=>r.status===200 || r.status===503));
      const written=await answerHandler(answerReq(item.scopedAnswerGrant));assert.equal(written.status,200,await written.clone().text());
      assert.equal(written.headers.get("Cache-Control"),"no-store");
      const writtenBody=await written.json();
      assert.equal((await answerHandler(answerReq(duplicateGrant,randomUUID()))).status,503,"two fetches at the same card generation cannot both write");
      const repeated=await answerHandler(answerReq(item.scopedAnswerGrant));assert.equal(repeated.status,200);assert.deepEqual(await repeated.json(),writtenBody);
      const recover=createScopedStudyAnswerReceiptRoute({enabled:()=>true,authenticatedSession:async()=>({subject,sessionId:"f0000000-0000-4000-8000-000000000002"}),sql:()=>db,secret:()=>secret,lockSession});
      const recovered=await recover(answerReq(item.scopedAnswerGrant));assert.equal(recovered.status,200);assert.deepEqual(await recovered.json(),writtenBody);
      assert.equal(recovered.headers.get("Cache-Control"),"no-store");assert.equal(recovered.headers.get("Vercel-CDN-Cache-Control"),"no-store");
      assert.equal((await recover(answerReq(item.scopedAnswerGrant+"x"))).status,403);
      assert.equal((await recover(answerReq(item.scopedAnswerGrant,answerId,"困難"))).status,404);
      assert.equal((await recover(answerReq(item.scopedAnswerGrant,"a0000000-0000-4000-8000-999999999999"))).status,404);
      const recoverOther=createScopedStudyAnswerReceiptRoute({enabled:()=>true,authenticatedSession:async()=>({subject:other,sessionId}),sql:()=>db,secret:()=>secret,lockSession});
      assert.equal((await recoverOther(answerReq(item.scopedAnswerGrant))).status,403);
      assert.equal(Number((await db`SELECT review_count FROM user_cards WHERE user_id=${subject}::uuid AND card_id=${reviewId}`)[0].review_count),1);
      assert.equal((await answerHandler(answerReq(item.scopedAnswerGrant,answerId,"困難"))).status,503);
      const newId=`b0000000-0000-4000-8000-${String(serial).padStart(12,"0")}`;
      assert.equal((await answerHandler(answerReq(item.scopedAnswerGrant,newId))).status,503, "a grant cannot authorize an arbitrary second attempt");
      for(const [index,rating] of ["穩定","困難","熟練","重來"].entries()) {
        await db`UPDATE user_cards SET next_review_at=now()-interval '1 second' WHERE user_id=${subject}::uuid AND card_id=${reviewId}`;
        const nextQueue=await handler(new Request(`https://example.test/api/study/queue?regionalProjection=1&destination=${destination}&learning=${learning}&textPractice=1&limit=4&mode=review`));
        assert.equal(nextQueue?.status,200);
        const nextBody=await nextQueue!.json(), nextItem=nextBody.queue.find((v:{word:{id:string}})=>v.word.id==="test-bus");
        const nextId=`e0000000-0000-4000-8000-${String(serial*10+index).padStart(12,"0")}`;
        const nextRequest=new Request("https://example.test/api/study/scoped-answer",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({grant:nextItem.scopedAnswerGrant,answerId:nextId,rating,activity:index===0?"new_recognize":"mcq"})});
        const nextAnswer=await answerHandler(nextRequest);assert.equal(nextAnswer.status,200);
        if(index===0){
          assert.equal(Number((await db`SELECT interval_days FROM user_cards WHERE user_id=${subject}::uuid AND card_id=${reviewId}`)[0].interval_days),7.2);
          const log=await db`SELECT activity,metadata FROM study_logs WHERE user_id=${subject}::uuid AND metadata->>'activityDetail'='new_recognize'`;
          assert.ok(log.some(row=>row.activity==="flashcard"));
        }
      }
      await db`DELETE FROM user_cards WHERE user_id=${subject}::uuid AND card_id=${reviewId}`;
      await db`DELETE FROM user_words WHERE user_id=${subject}::uuid AND word_id='test-bus'`;
      await db`UPDATE words SET category='transportation' WHERE id='test-bus'`;
      assert.equal((await handler(req))?.status,503);
      await db`UPDATE words SET category='campus',also_known_as=ARRAY['changed alias'] WHERE id='test-bus'`;
      // A changed live answer set or choice pool cannot reuse the old cue.
      if(learning==="zh-en")assert.equal((await handler(req))?.status,503);
      await db`UPDATE words SET also_known_as=ARRAY[]::text[] WHERE id='test-bus'`;
      await db`UPDATE user_atlas_scope_settings SET destination=${destination==="japan"?"australia":"japan"},revision=${releaseId}::uuid WHERE user_id=${subject}::uuid`;
      assert.equal((await handler(req))?.status,503);
      const railGrant=body.queue.find((v:{word:{id:string}})=>v.word.id==="test-rail").scopedAnswerGrant;
      const railAnswer=`c0000000-0000-4000-8000-${String(serial).padStart(12,"0")}`;
      assert.equal((await answerHandler(answerReq(railGrant,railAnswer))).status,503);
      assert.equal((await recoveryHandler(answerReq(railGrant,railAnswer))).status,409);
      await db`UPDATE user_atlas_scope_settings SET destination=${destination},revision=${rev}::uuid WHERE user_id=${subject}::uuid`;
      const imageCueId=`60000000-0000-4000-8000-${String(serial*10+3).padStart(12,"0")}`;
      let signalReached!:()=>void, releaseRecheck!:()=>void;
      const reached=new Promise<void>(resolve=>{signalReached=resolve}), barrier=new Promise<void>(resolve=>{releaseRecheck=resolve});
      let transactions=0;
      const proxied=new Proxy(db,{get(target,key,receiver){
        if(key==="begin")return async (body:Parameters<typeof db.begin>[0])=>{
          transactions++;if(transactions===2){signalReached();await barrier;}
          return target.begin(body as never);
        };
        return Reflect.get(target,key,receiver);
      }});
      const racedHandler=createScopedStudyQueueRoute({enabled:()=>true,authenticatedSession:async()=>({subject,sessionId}),sql:()=>proxied,answerSigningKey:()=>secret,sessionActive});
      const raced=racedHandler(req);
      let timer: ReturnType<typeof setTimeout>;
      const timed=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{releaseRecheck();reject(Error("recheck barrier not reached"));},5000);});
      await Promise.race([reached,timed]);
      try { await writer`UPDATE atlas_reviewed_practice_cues SET revoked_at=now() WHERE revision=${imageCueId}::uuid`; }
      finally { clearTimeout(timer!); releaseRecheck(); }
      assert.equal((await raced)?.status,503, "cue revoked after the first snapshot must not be delivered");
      assert.equal((await answerHandler(answerReq(railGrant,railAnswer))).status,503, "revoked cue cannot authorize an answer");
      assert.equal((await recoveryHandler(answerReq(railGrant,railAnswer))).status,409, "revoked cue cannot be reauthorized");
      assert.equal((await handler(req))?.status,503, "missing image-item fallback must fail closed");
      const imageEntry=manifest.entries.find(e=>e.base.id==="test-rail")!, imageAnswer=pool.pool.find(p=>p.wordId==="test-rail")!;
      const invalidImageId=`90000000-0000-4000-8000-${String(serial).padStart(12,"0")}`;
      await db`INSERT INTO atlas_reviewed_practice_cues VALUES (${invalidImageId}::uuid,'test-rail',${destination},${learning},'zh-Hant','🚆？！',${explicitPolicyDigest(imageEntry.candidate)},${explicitPolicyDigest({label:imageAnswer.back,aliases:imageAnswer.exclusions??[]})},${pool.sha256},${"e".repeat(64)},'fixture reviewer',now(),NULL)`;
      assert.equal((await handler(req))?.status,503, "an image item's fallback needs a Unicode letter or number");
      await db`UPDATE atlas_reviewed_practice_cues SET revoked_at=now() WHERE revision=${invalidImageId}::uuid`;
      const replacementId=`70000000-0000-4000-8000-${String(serial).padStart(12,"0")}`;
      await db`INSERT INTO atlas_reviewed_practice_cues VALUES (${replacementId}::uuid,'test-rail',${destination},${learning},'zh-Hant','synthetic hint',${explicitPolicyDigest(imageEntry.candidate)},${explicitPolicyDigest({label:imageAnswer.back,aliases:imageAnswer.exclusions??[]})},${pool.sha256},${"e".repeat(64)},'fixture reviewer',now(),NULL)`;
      assert.equal((await handler(req))?.status,200);
      await db`UPDATE atlas_reviewed_practice_cues SET revoked_at=now() WHERE revision=${cueId}::uuid`;
      assert.equal((await handler(req))?.status,503);
      for(const [n, invalidCue] of ["？！", "🚌✨"].entries()) {
        const invalidId=`80000000-0000-4000-8000-${String(serial*10+n).padStart(12,"0")}`;
        await db`INSERT INTO atlas_reviewed_practice_cues VALUES (${invalidId}::uuid,'test-bus',${destination},${learning},'zh-Hant',${invalidCue},${explicitPolicyDigest(candidate)},${explicitPolicyDigest({label:answer.back,aliases:answer.exclusions??[]})},${pool.sha256},${"e".repeat(64)},'fixture reviewer',now(),NULL)`;
        assert.equal((await handler(req))?.status,503, "a cue needs a Unicode letter or number");
        await db`UPDATE atlas_reviewed_practice_cues SET revoked_at=now() WHERE revision=${invalidId}::uuid`;
      }
      const leakId=`40000000-0000-4000-8000-${String(serial).padStart(12,"0")}`;
      await db`INSERT INTO atlas_reviewed_practice_cues VALUES (${leakId}::uuid,'test-bus',${destination},${learning},'zh-Hant',${learning==="zh-en"?"ＢＵＳ":"バス"},${explicitPolicyDigest(candidate)},${explicitPolicyDigest({label:answer.back,aliases:answer.exclusions??[]})},${pool.sha256},${"e".repeat(64)},'fixture reviewer',now(),NULL)`;
      assert.equal((await handler(req))?.status,503);
      await db`UPDATE atlas_reviewed_practice_cues SET revoked_at=now() WHERE revision=${leakId}::uuid`;
      if(learning==="zh-en"){
        const aliasId=`50000000-0000-4000-8000-${String(serial).padStart(12,"0")}`;
        await db`INSERT INTO atlas_reviewed_practice_cues VALUES (${aliasId}::uuid,'test-bus',${destination},${learning},'zh-Hant','ＣＯＡＣＨ',${explicitPolicyDigest(candidate)},${explicitPolicyDigest({label:answer.back,aliases:answer.exclusions??[]})},${pool.sha256},${"e".repeat(64)},'fixture reviewer',now(),NULL)`;
        assert.equal((await handler(req))?.status,503);
        await db`UPDATE atlas_reviewed_practice_cues SET revoked_at=now() WHERE revision=${aliasId}::uuid`;
      }
      const unauthorized=createScopedStudyQueueRoute({enabled:()=>true,authenticatedSession:async()=>({subject:other,sessionId}),sql:()=>db,answerSigningKey:()=>secret,sessionActive});assert.equal((await unauthorized(req))?.status,503);
      // A previously issued, still-valid grant cannot cross release revocation.
      // Use the signed rail grant; its cue was replaced above, so obtain a fresh one.
      const newBusCue=`d0000000-0000-4000-8000-${String(serial).padStart(12,"0")}`;
      await db`INSERT INTO atlas_reviewed_practice_cues VALUES (${newBusCue}::uuid,'test-bus',${destination},${learning},'zh-Hant','提示一',${explicitPolicyDigest(candidate)},${explicitPolicyDigest({label:answer.back,aliases:answer.exclusions??[]})},${pool.sha256},${"e".repeat(64)},'fixture reviewer',now(),NULL)`;
      const fresh=await handler(req);assert.equal(fresh?.status,200);
      const freshBody=await fresh!.json();
      const freshGrant=freshBody.queue.find((v:{word:{id:string}})=>v.word.id==="test-rail").scopedAnswerGrant;
      await db`UPDATE atlas_scoped_queue_releases SET revoked_at=now() WHERE revision=${releaseId}::uuid`;
      assert.equal((await answerHandler(answerReq(freshGrant,railAnswer))).status,503,"revoked release cannot authorize an answer");
      assert.equal((await recoveryHandler(answerReq(freshGrant,railAnswer))).status,409,"revoked release cannot be reauthorized");
    }
    await db`INSERT INTO words (id,category,status) VALUES ('drivers-license','transportation','published')`;
    await db`INSERT INTO word_terms (word_id,language,term) VALUES ('drivers-license','en',${"driver's license"})`;
    const licenceEntry={wordId:"drivers-license",category:"transportation",reviewedHeadword:"driver licence"};
    await db.begin(async tx=>{
      const access={tier:"pro",policy:"v2"} as const;
      const scoped=await buildScopedChoicePoolInTransaction(tx,{destination:"australia",learning:"zh-en"},[licenceEntry],access);
      assert.equal(scoped.pool[0].back,"driver licence");
      assert.ok(scoped.pool[0].exclusions?.includes("driver's license"));
      await assert.rejects(buildScopedChoicePoolInTransaction(tx,{destination:"japan",learning:"zh-en"},[licenceEntry],access),/scoped choices unavailable/);
      const shared={...licenceEntry,reviewedHeadword:"driver's license"};
      const japaneseScope=await buildScopedChoicePoolInTransaction(tx,{destination:"japan",learning:"zh-en"},[shared],access);
      assert.equal(japaneseScope.pool[0].back,"driver's license");
    });
    const disabled=createScopedStudyQueueRoute({enabled:()=>false,authenticatedSession:async()=>({subject,sessionId}),sql:()=>db,answerSigningKey:()=>secret,sessionActive});
    assert.equal((await disabled(new Request("https://example.test/api/study/queue?regionalProjection=1&destination=japan&learning=zh-en&textPractice=1")))?.status,503);
    assert.equal(await disabled(new Request("https://example.test/api/study/queue?mode=new")),undefined);
    const anonymous=createScopedStudyQueueRoute({enabled:()=>true,authenticatedSession:async()=>null,sql:()=>db,answerSigningKey:()=>secret,sessionActive});
    assert.equal((await anonymous(new Request("https://example.test/api/study/queue?regionalProjection=1&destination=japan&learning=zh-en&textPractice=1")))?.status,401);
    for(const faulty of [createScopedStudyQueueRoute({enabled:()=>true,authenticatedSession:async()=>{throw Error("secret");},sql:()=>db,answerSigningKey:()=>secret,sessionActive}),createScopedStudyQueueRoute({enabled:()=>true,authenticatedSession:async()=>({subject,sessionId}),sql:()=>{throw Error("secret");},answerSigningKey:()=>secret,sessionActive})]){
      const r=await faulty(new Request("https://example.test/api/study/queue?regionalProjection=1&destination=japan&learning=zh-en&textPractice=1"));
      assert.equal(r?.status,503);assert.equal(r?.headers.get("Cache-Control"),"no-store");assert.equal(r?.headers.get("Vercel-CDN-Cache-Control"),"no-store");assert.ok(!(await r!.text()).includes("secret"));
    }
    const abort=new AbortController();abort.abort();
    const stopped=await handler(new Request("https://example.test/api/study/queue?regionalProjection=1&destination=japan&learning=zh-en&textPractice=1",{signal:abort.signal}));
    assert.equal(stopped?.status,503);assert.equal(stopped?.headers.get("Cache-Control"),"no-store");assert.equal(stopped?.headers.get("Vercel-CDN-Cache-Control"),"no-store");
    await assert.rejects(db`DELETE FROM atlas_scoped_answer_receipts WHERE subject_id=${subject}::uuid`);
    await assert.rejects(db`DELETE FROM atlas_scoped_answer_recoveries WHERE subject_id=${subject}::uuid`);
    const subjectOwner=(await db`SELECT owner_id::text AS owner_id FROM atlas_srs_owners WHERE user_id=${subject}::uuid`)[0].owner_id;
    await db`DELETE FROM auth.users WHERE id=${subject}::uuid`;
    for(const table of ["atlas_srs_card_events","atlas_srs_word_events","atlas_srs_reset_events","atlas_scoped_answer_receipts","atlas_scoped_answer_recoveries"]) {
      assert.equal(Number((await db.unsafe(`SELECT count(*)::text AS n FROM ${table} WHERE ${table.startsWith("atlas_srs_")?"owner_id":"subject_id"}=$1::uuid`,[table.startsWith("atlas_srs_")?subjectOwner:subject]))[0].n),0,`${table} must cascade on account deletion`);
    }
  } finally {if(prior===undefined)delete process.env.MEMBERSHIP_POLICY;else process.env.MEMBERSHIP_POLICY=prior;await db.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await db`DELETE FROM auth.sessions WHERE id IN (${sessionId}::uuid,'f0000000-0000-4000-8000-000000000002'::uuid)`;await db`DELETE FROM auth.users WHERE id IN (${subject}::uuid,${other}::uuid)`;await db.end();await writer.end();}
});
