import test from "node:test";
import assert from "node:assert/strict";
import postgres from "postgres";
import { readScopedDueInTransaction, type ScopedDueScope } from "../lib/scoped-study-due";
import { readScopedChoiceCatalogInTransaction } from "../lib/scoped-study-choice-catalog";

const url = process.env.AU_TEST_DATABASE_URL;
test("scoped due selection uses subject, scope revision and reviewed mainline without direction-based region inference", { skip: !url }, async () => {
  const address = new URL(url!);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(address.hostname));
  assert.equal(address.pathname, "/tuji_au_test");
  const db = postgres(url!, { max: 1 });
  const schema = `scoped_due_${process.pid}_${Date.now()}`;
  const user = "00000000-0000-4000-8000-000000000001";
  const other = "00000000-0000-4000-8000-000000000002";
  const revision = "10000000-0000-4000-8000-000000000001";
  const previousPolicy = process.env.MEMBERSHIP_POLICY;
  process.env.MEMBERSHIP_POLICY = "v2";
  try {
    await db.unsafe(`CREATE SCHEMA ${schema}`);
    await db.unsafe(`SET search_path TO ${schema}`);
    await db.unsafe(`CREATE TABLE words(id text PRIMARY KEY,category text,status text,deleted_at timestamptz,part_of_speech text,cefr_level text,also_known_as text[],pronunciation text);
      CREATE TABLE word_terms(word_id text,language text,term text,pronunciation text,reading text);
      CREATE TABLE word_definitions(word_id text,language text,definition text,sort_order int);
      CREATE TABLE word_relations(source_word_id text,target_word_id text,relation_type text);
      CREATE TABLE user_atlas_scope_settings(user_id uuid PRIMARY KEY,destination text,learning_direction text,revision uuid);
      CREATE TABLE user_entitlements(user_id uuid PRIMARY KEY,tier text,expires_at timestamptz);
      CREATE TABLE user_entitlement_grants(user_id uuid,expires_at timestamptz,revoked_at timestamptz);
      CREATE TABLE user_lifetime_entitlements(user_id uuid,revoked_at timestamptz);
      CREATE TABLE credit_user_policies(user_id uuid,environment text,billing_mode text);
      CREATE TABLE cards(id bigint PRIMARY KEY,word_id text,card_type text,front text,back text,explanation text,tags text[],deck_key text);
      CREATE TABLE user_cards(user_id uuid,card_id bigint,status text,interval_days int,next_review_at timestamptz,review_count int,mistake_count int,last_rating text,last_reviewed_at timestamptz);`);
    await db`INSERT INTO words VALUES ('main-word','campus','published',NULL,'noun','A1',ARRAY['alias'],'pron'),('extension-word','campus','published',NULL,'noun','A1',ARRAY[]::text[],'pron'),('paid-word','transportation','published',NULL,'noun','A1',ARRAY[]::text[],'pron')`;
    await db`INSERT INTO word_terms VALUES ('main-word','en','main',NULL,NULL),('main-word','ja','主',NULL,NULL),('extension-word','en','extension',NULL,NULL),('extension-word','ja','延長',NULL,NULL)`;
    await db`INSERT INTO word_definitions VALUES ('main-word','zh','主題',0),('extension-word','zh','延伸',0)`;
    await db`INSERT INTO word_relations VALUES ('main-word','extension-word','confusing')`;
    await db`INSERT INTO user_atlas_scope_settings VALUES (${user}::uuid,'japan','zh-en',${revision}::uuid)`;
    for (const [id, word, deck] of [[1,"main-word","image-en"],[2,"extension-word","image-en"],[3,"paid-word","image-en"],[4,"main-word","image-ja"],[5,"extension-word","image-ja"],[6,"paid-word","image-ja"]] as const) {
      await db`INSERT INTO cards VALUES (${id},${word},'單字卡','front','back',NULL,ARRAY[]::text[],${deck})`;
    }
    for (const id of [2,5]) await db`INSERT INTO user_cards VALUES (${user}::uuid,${id},'learning',1,now()-interval '1 day',1,0,NULL,NULL)`;
    await db`INSERT INTO user_cards VALUES (${other}::uuid,1,'learning',1,now()-interval '1 day',1,0,NULL,NULL)`;
    const entries = [{wordId:"main-word",category:"campus",mainline:true},{wordId:"extension-word",category:"campus",mainline:false},{wordId:"paid-word",category:"transportation",mainline:true}];
    const read = (scope: ScopedDueScope, mode: "new" | "review" | "both", who = user) => db.begin(async tx => {
      await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
      return readScopedDueInTransaction(tx, who, scope, entries, {mode,limit:10,newLimit:10});
    });
    const filtered = (scope: ScopedDueScope, categories: string[]) => db.begin(async tx => {
      await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
      return readScopedDueInTransaction(tx,user,scope,entries,{mode:"both",limit:10,newLimit:10,categories});
    });
    for (const destination of ["japan","australia"] as const) for (const learning of ["zh-en","zh-ja"] as const) {
      await db`UPDATE user_atlas_scope_settings SET destination=${destination},learning_direction=${learning} WHERE user_id=${user}::uuid`;
      const scope = {destination,learning,revision};
      const fresh = await read(scope,"new");
      assert.deepEqual(fresh.map(v => v.row.word_id),["main-word"]);
      assert.equal(fresh[0].row.id,learning === "zh-ja" ? 4 : 1);
      const due = await read(scope,"review");
      assert.deepEqual(due.map(v => v.row.word_id),["extension-word"]);
      assert.equal(due[0].row.id,learning === "zh-ja" ? 5 : 2);
      assert(due[0].isReview);
      assert.equal(due[0].row.card_id,due[0].row.id);
      assert.equal(due[0].row.deck_key,learning === "zh-ja" ? "image-ja" : "image-en");
      assert.deepEqual((await filtered(scope,["campus"])).map(v=>v.row.word_id),["extension-word","main-word"]);
      assert.deepEqual(await filtered(scope,["transportation"]),[]);
      await db`DELETE FROM user_cards WHERE user_id=${user}::uuid AND card_id=${due[0].row.id}`;
      const explicit = await db.begin(tx => readScopedDueInTransaction(tx,user,scope,entries,
        {mode:"new",limit:10,newLimit:10,wordIds:["extension-word"]}));
      assert.deepEqual(explicit.map(v=>v.row.word_id),["extension-word"]);
      await db`INSERT INTO user_cards VALUES (${user}::uuid,${due[0].row.id},'learning',1,now()-interval '1 day',1,0,NULL,NULL)`;
      await assert.rejects(() => read({...scope,revision:"20000000-0000-4000-8000-000000000001"},"both"),/unavailable/);
      await assert.rejects(() => read(scope,"both",other),/unavailable/);
      const choices = [{wordId:"main-word",category:"campus",reviewedHeadword:learning === "zh-en" ? "main" : "主"},
        {wordId:"extension-word",category:"campus",reviewedHeadword:learning === "zh-en" ? "extension" : "延長"}];
      const readChoices = (list: typeof choices) => db.begin(async tx => {
        await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
        return readScopedChoiceCatalogInTransaction(tx,user,scope,list);
      });
      const pool = await readChoices(choices);
      assert.equal(pool.pool.length,2);
      assert.match(pool.sha256,/^[0-9a-f]{64}$/);
      assert.equal(pool.pool[0].language,learning === "zh-ja" ? "ja" : "en");
      await assert.rejects(() => readChoices([{...choices[0],reviewedHeadword:"stale"},choices[1]]),/unavailable/);
    }
    await db`INSERT INTO words VALUES ('transit-ic-card','campus','published',NULL,'noun','A1',ARRAY[]::text[],'pron')`;
    await db`INSERT INTO word_terms VALUES ('transit-ic-card','en','transit IC card',NULL,NULL),('transit-ic-card','ja','交通系ICカード',NULL,NULL)`;
    for (const [destination,learning,term] of [
      ["australia","zh-en","Opal card"],["japan","zh-en","transit IC card"],["australia","zh-ja","交通系ICカード"],
    ] as const) {
      await db`UPDATE user_atlas_scope_settings SET destination=${destination},learning_direction=${learning} WHERE user_id=${user}::uuid`;
      const scope={destination,learning,revision};
      const readChoice = (reviewedHeadword:string) => db.begin(tx=>readScopedChoiceCatalogInTransaction(tx,user,scope,[
        {wordId:"transit-ic-card",category:"campus",reviewedHeadword},
      ]));
      const {pool} = await readChoice(term);
      assert.equal(pool[0].back,term);
      if (term==="Opal card") assert(pool[0].exclusions?.includes("transit IC card"));
      await assert.rejects(()=>readChoice(term==="Opal card"?"transit IC card":"Opal card"),/unavailable/);
    }
  } finally {
    if (previousPolicy === undefined) delete process.env.MEMBERSHIP_POLICY; else process.env.MEMBERSHIP_POLICY = previousPolicy;
    await db.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
  }
});
