import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import postgres from "postgres";
import ts from "typescript";
import { createHash } from "node:crypto";
import { createExplicitAtlasWordsRoute } from "../lib/explicit-atlas-words-route";
import { createExplicitAtlasSearchRoute } from "../lib/explicit-atlas-search-route";
import { primaryChinese } from "../types";
import { targetLanguageFor } from "../lib/settings";
import { MIN_SPANS_VERSION } from "../lib/example-spans";
import { australianRentalBatchReady, australianRentalGate } from "../lib/catalogue/australian-rental-gate";
import { AUSTRALIAN_RENTAL_WORDS, australianRentalBatchActive, filterIncompleteRentalRows } from "../lib/australian-categories";

const url = process.env.AU_TEST_DATABASE_URL;
test("explicit atlas raw input uses real uncached SQL and never falls back to static data", { skip: !url }, async () => {
  const parsed = new URL(url!);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname));
  assert.equal(parsed.pathname, "/tuji_au_test");
  const sql = postgres(url!, { max: 1 });
  const writer = postgres(url!, { max: 1 });
  const schema = `p0_raw_${process.pid}_${Date.now()}`;
  try {
    await sql.unsafe(`CREATE SCHEMA ${schema}`);
    await sql.unsafe(`SET search_path TO ${schema}`);
    await writer.unsafe(`SET search_path TO ${schema}`);
    await sql.unsafe(`
      CREATE TABLE words (id text PRIMARY KEY, word text, also_known_as text[] NOT NULL DEFAULT '{}', category text,
        part_of_speech text, pronunciation text, audio_url text, image_url text, cefr_level text, status text,
        collocations text[] NOT NULL DEFAULT '{}', note text, etymology text, chinese_definition text, forms jsonb,
        deleted_at timestamptz);
      CREATE TABLE word_definitions (word_id text, language text, definition text, cefr_level text, sort_order int);
      CREATE TABLE word_examples (id int PRIMARY KEY, word_id text, sentence text, cefr_level text, sort_order int);
      CREATE TABLE word_example_media (example_id int, locale text, url text);
      CREATE TABLE word_example_translations (example_id int, language text, translation text);
      CREATE TABLE word_relations (source_word_id text, target_word_id text, relation_type text, note text);
      CREATE TABLE word_tags (word_id text, tag_id text);
      CREATE TABLE word_media (word_id text, kind text, locale text, url text);
      CREATE TABLE word_localized_texts (word_id text, field text, language text, value text);
      CREATE TABLE word_terms (word_id text, language text, term text, pronunciation text, reading text, reading_segments jsonb);
      CREATE TABLE sentence_spans (sentence_language text, sentence text, text text, base_form text,
        part_of_speech text, reading text, word_id text, sort_order int, version int);
      CREATE TABLE sentence_span_glosses (sentence_language text, sentence text, sort_order int, language text, gloss text);
    `);
    await sql`INSERT INTO words (id,word,category,part_of_speech,pronunciation,image_url,status)
      VALUES ('p0-test-raw','train','transportation','noun','train','https://example.test/original.webp','published')`;
    await sql`INSERT INTO words (id,word,category,part_of_speech,pronunciation,image_url,status)
      VALUES ('share-house','share house','australia-housing','noun','x','https://example.test/x.webp','published')`;
    await sql`INSERT INTO word_definitions VALUES ('p0-test-raw','zh','原始解釋','A1',0), ('p0-test-raw','en','original definition','A1',0), ('p0-test-raw','ja','元の説明。','A1',0)`;
    await sql`INSERT INTO word_examples VALUES (1,'p0-test-raw','Original sentence.','A1',0), (2,'p0-test-raw','Second sentence.','B1',1)`;
    await sql`INSERT INTO word_example_translations VALUES (1,'zh','原句。'), (1,'ja','元の文。'), (2,'zh','次句。'), (2,'ja','次の文。')`;
    await sql`INSERT INTO word_example_media VALUES (1,'en-US','https://example.test/old.mp3')`;
    await sql`INSERT INTO word_media VALUES ('p0-test-raw','audio','en-US','https://example.test/word.mp3')`;
    await sql`INSERT INTO word_terms VALUES ('p0-test-raw','en','train','train',null,null), ('p0-test-raw','ja','電車',null,'でんしゃ',null)`;
    await sql`INSERT INTO sentence_spans VALUES ('en','Original sentence.','Original sentence.',null,'noun',null,null,0,1), ('ja','元の文。','元の文。',null,'noun','もとのぶん',null,0,1), ('en','original definition','original definition',null,'noun',null,null,0,1), ('en','changed fresh definition','changed fresh definition',null,'noun',null,null,0,1), ('en','after concurrent update','after concurrent update',null,'noun',null,null,0,1), ('ja','元の説明。','元の説明。',null,'noun','もとのせつめい',null,0,1), ('en','Second sentence.','Second sentence.',null,'noun',null,null,0,1), ('ja','次の文。','次の文。',null,'noun','つぎのぶん',null,0,1)`;
    await sql`INSERT INTO sentence_span_glosses VALUES ('en','Original sentence.',0,'zh-Hant','原本的'), ('ja','元の文。',0,'zh-Hant','原本')`;
    const file = ts.createSourceFile("data.ts", fs.readFileSync(new URL("../lib/data.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
    const names = ["parseJsonbColumn", "rowToWord", "fetchCatalogueShardUncached", "explicitRawEntriesInTransaction", "getExplicitAtlasRawEntriesUncached", "getExplicitAtlasWordInputSnapshotUncached"];
    const source = names.map((name) => {
      const declaration = file.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name);
      assert.ok(declaration, name);
      return declaration.getText(file).replace(/^export\s+/, "");
    }).join("\n");
    const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
    let enabled = true;
    const testVariants: Record<string, { visibility: "australia-only" }> = {};
    const dependencies = {
      getSql: () => enabled ? sql : null,
      dbEnabled: () => enabled,
      CATALOGUE_SHARDS: 8,
      SHARD_WARN_BYTES: 1024 * 1024,
      primaryChinese, australianRentalGate, AUSTRALIAN_RENTAL_WORDS, filterIncompleteRentalRows,
      australianRentalBatchActive, australianVariants: testVariants,
      australianRentalBatchReady, targetLanguageFor, MIN_SPANS_VERSION,
    };
    // Delay shards 1..7 until a separate connection commits a write after
    // shard 0. A READ COMMITTED implementation would then mix old and new.
    let enabledBarrier = false;
    const afterShardZero = async () => {
      if (!enabledBarrier) return;
      await writer`UPDATE word_definitions SET definition = 'after concurrent update' WHERE language = 'en'`;
      await writer`UPDATE word_terms SET term = 'new train' WHERE word_id = 'p0-test-raw' AND language = 'en'`;
      await writer`UPDATE word_terms SET term = '新電車' WHERE word_id = 'p0-test-raw' AND language = 'ja'`;
      await writer`UPDATE sentence_span_glosses SET gloss = 'changed en' WHERE sentence_language = 'en' AND sentence = 'Original sentence.'`;
      await writer`UPDATE sentence_span_glosses SET gloss = 'changed ja' WHERE sentence_language = 'ja' AND sentence = '元の文。'`;
      await writer`UPDATE words SET image_url = 'https://example.test/new.webp' WHERE id = 'p0-test-raw'`;
      await writer`UPDATE word_media SET url = 'https://example.test/new-word.mp3' WHERE word_id = 'p0-test-raw'`;
      await writer`UPDATE word_example_media SET url = 'https://example.test/new-example.mp3' WHERE example_id = 1`;
    };
    const wrapped = `${js}
const originalShard = fetchCatalogueShardUncached;
      let release; const ready = new Promise(resolve => { release = resolve; });
      fetchCatalogueShardUncached = async (shard, connection) => {
        if (!barrierEnabled()) return originalShard(shard, connection);
        if (shard === 0) { const rows = await originalShard(shard, connection); await afterShardZero(); release(); return rows; }
        await ready; return originalShard(shard, connection);
      };
      return {getExplicitAtlasRawEntriesUncached, getExplicitAtlasWordInputSnapshotUncached}`;
    const { getExplicitAtlasRawEntriesUncached, getExplicitAtlasWordInputSnapshotUncached } = new Function(...Object.keys(dependencies), "afterShardZero", "barrierEnabled", wrapped)(...Object.values(dependencies), afterShardZero, () => enabledBarrier);
    const first = await getExplicitAtlasRawEntriesUncached();
    assert.equal(first.length, 1);
    assert.equal(first[0].word.id, "p0-test-raw", "partially published reserved rental batch is absent");
    assert.equal(first[0].word.englishDefinition, "original definition");
    assert.equal(first[0].word.examples[0].audioUrls["en-US"], "https://example.test/old.mp3");
    assert.equal(first[0].word.imageUrl, "https://example.test/original.webp");
    for (const destination of ["japan", "australia"]) {
      for (const learning of ["zh-en", "zh-ja"]) {
        const snap = await getExplicitAtlasWordInputSnapshotUncached("p0-test-raw", destination, learning);
        assert.equal(snap.destination, destination);
        assert.equal(snap.learning, learning);
        assert.equal(snap.readyToPublish, false);
        assert.equal(snap.terms.length, 2);
        assert.deepEqual([...new Set(snap.spans.map((span: {sentence_language: string}) => span.sentence_language))].sort(), ["en", "ja"]);
        assert.ok(snap.spans.some((span: {sentence: string}) => span.sentence === "Original sentence."));
        assert.ok(snap.spans.some((span: {sentence: string}) => span.sentence === "元の文。"));
      }
    }
    // Synthetic, test-owned registry and principal: this exercises the SAME
    // route seam and real PostgreSQL snapshot reader, not real authentication,
    // production review, pool completeness, or the deployed route binding.
    const hash=(v:string)=>createHash("sha256").update(v).digest("hex");
    const makeSpans=(i:number,lang:"en"|"ja")=>lang==="en"
      ? [{text:i?"Blue":"Clean",glosses:{"zh-Hant":"甲",en:"first",ja:"一"},wordId:i?"test-blue":"test-clean"},{text:" ",glosses:{}},{text:"bus",glosses:{"zh-Hant":"乙",en:"second",ja:"二"},wordId:"p0-test-raw"}]
      : [{text:"バス",glosses:{"zh-Hant":"甲",en:"first",ja:"一"},reading:"ばす",wordId:"p0-test-raw"},{text:i?"に":"を",glosses:{}},{text:i?"乗る":"見る",glosses:{"zh-Hant":"乙",en:"second",ja:"二"},reading:i?"のる":"みる"}];
    const texts=(i:number)=>i?{en:"Blue bus",ja:"バスに乗る","zh-Hant":"藍色巴士"}:{en:"Clean bus",ja:"バスを見る","zh-Hant":"乾淨巴士"};
    const catalogue={en:{"p0-test-raw":{terms:["bus"],status:"published",reviewDestinations:["japan","australia"]},"test-clean":{terms:["clean"],status:"published",reviewDestinations:["japan","australia"]},"test-blue":{terms:["blue"],status:"published",reviewDestinations:["japan","australia"]}},ja:{"p0-test-raw":{terms:["バス"],status:"published",reviewDestinations:["japan","australia"]}}};
    let removeAudio=false, wrongScope=false, mainline=true, policyMutation="", practiceMode:"text"|"image"="text";
    const readFixture: Parameters<typeof createExplicitAtlasWordsRoute>[0]["read"]=async(req,scope)=>{
      if(req.headers.get("x-fixture-principal")!=="account-a") throw new Error("unauthorized synthetic subject");
      const snap=await getExplicitAtlasWordInputSnapshotUncached("p0-test-raw",scope.destination,scope.learning);
      const target=scope.learning==="zh-en"?"en":"ja", term=snap.terms.find((x:{language:string})=>x.language===target);
      const base={...snap.source.word,word:term.term,targetLanguage:target,reading:term.reading??undefined,pronunciation:term.pronunciation??term.reading??snap.source.word.pronunciation};
      const audio=(source:string)=>Object.fromEntries(["en-US","en-GB","en-AU","ja-JP"].map(locale=>[locale,{url:`https://example.test/${locale}-${hash(source)}.mp3`,fileSha256:hash(`${locale}:${source}`),sourceTextSha256:hash(source),reviewed:true}]));
      const evidence=(sentence:string,spans:ReturnType<typeof makeSpans>)=>({reviewed:true,sourceTextSha256:hash(sentence),spansSha256:hash(JSON.stringify(spans)),reviewSha256:"c".repeat(64),wordIds:[...new Set(spans.flatMap(x=>x.wordId?[x.wordId]:[]))].sort()});
      const examples=[0,1].map(i=>{const value=texts(i),spans={en:makeSpans(i,"en"),ja:makeSpans(i,"ja")};return {...value,sortOrder:i,cefrLevel:i?"B1":"A1",spans,audio:audio(value[target]),mentions:{en:evidence(value.en,spans.en),ja:evidence(value.ja,spans.ja)}};});
      const candidate={id:base.id,destination:wrongScope?(scope.destination==="japan"?"australia":"japan"):scope.destination,learning:scope.learning,ui:scope.ui,baseSha256:hash(JSON.stringify(base)),contentReviewSha256:"b".repeat(64),mentionCatalogueSha256:hash(JSON.stringify(catalogue)),image:{url:`https://example.test/${scope.destination}.webp`,fileSha256:"a".repeat(64),reviewed:true},headwordAudio:removeAudio?{}:audio(base.word),headwordGloss:{en:"train",ja:"電車","zh-Hant":"列車"},explanation:texts(0),definition:{...texts(0),spans:{en:makeSpans(0,"en"),ja:makeSpans(0,"ja")}},examples};
      const policy={wordId:base.id,subjectId:"account-a",destination:scope.destination,learning:scope.learning,ui:scope.ui,candidateSha256:hash(JSON.stringify(candidate)),mainline,practiceMode};
      const approvedPolicySha256=new Set([hash(JSON.stringify(policy))]);
      const altered={...policy,...(policyMutation==="mainline"?{mainline:!mainline}:{}),...(policyMutation==="practice"?{practiceMode:"image"}:{}),...(policyMutation==="pending"?{practiceMode:"pending"}:{}),...(policyMutation==="subject"?{subjectId:"account-b"}:{}),...(policyMutation==="scope"?{destination:scope.destination==="japan"?"australia":"japan"}:{}),...(policyMutation==="candidate"?{candidateSha256:"0".repeat(64)}:{})};
      // Even a provider accidentally approving an unresolved mode must not
      // promote it to an image or text question.
      if(policyMutation==="pending")approvedPolicySha256.add(hash(JSON.stringify(altered)));
      const entry={base,candidate,registry:{enabled:true,approvedCandidateSha256:new Set([hash(JSON.stringify(candidate))]),mentionCatalogue:catalogue,reviewPool:{subjectId:"account-a",destination:scope.destination,learning:scope.learning,wordIds:target==="en"?["p0-test-raw","test-clean","test-blue"]:["p0-test-raw"],sourceSnapshotSha256:"d".repeat(64)}},access:{subjectId:"account-a",wordId:base.id,destination:scope.destination,learning:scope.learning,allowed:true},policy:altered};
      return {subjectId:"account-a",scopeRevision:"11111111-1111-4111-8111-111111111111",entries:[entry],approvedPolicySha256} as never;
    };
    const handler=createExplicitAtlasWordsRoute({enabled:()=>true,authenticatedSubject:async()=>"account-a",read:readFixture});
    let removeSearchApproval=false,searchWrongSubject=false;
    const search=createExplicitAtlasSearchRoute({enabled:()=>true,read:async(req,scope)=>{
      const {entries,approvedPolicySha256}=await readFixture(req,scope,"account-a");
      const searchEntries=entries.map(item=>({...item,practiceMode:item.policy.practiceMode,evidence:{wordId:item.base.id,subjectId:searchWrongSubject?"account-b":"account-a",destination:scope.destination,learning:scope.learning,ui:scope.ui,terms:["synthetic-legacy-alias"],practiceMode:item.policy.practiceMode,candidateSha256:hash(JSON.stringify(item.candidate))}}));
      return {subjectId:"account-a",entries:searchEntries,approvedPolicySha256,approvedSearchSha256:new Set(removeSearchApproval?[]:searchEntries.map(item=>hash(JSON.stringify(item.evidence))))};
    }});
    for(const destination of ["japan","australia"]) for(const learning of ["zh-en","zh-ja"]) for(const lang of ["zh-Hant","zh-Hans","en","ja"]) for(const mode of ["text","image"] as const) {
      practiceMode=mode;
      const req=new Request(`https://example.test/api/words?regionalProjection=1&destination=${destination}&learning=${learning}&lang=${lang}`,{headers:{"x-fixture-principal":"account-a"}});
      const list=await handler(req),detail=await handler(req,"p0-test-raw");
      assert.equal(list?.status,200);assert.equal(detail?.status,200);assert.equal(list?.headers.get("Cache-Control"),"no-store");assert.equal(detail?.headers.get("Vercel-CDN-Cache-Control"),"no-store");
      const listBody=await list!.json(),detailBody=await detail!.json();assert.equal(listBody.total,1);assert.equal(listBody.words[0].textPromptOnly,mode==="text"?true:undefined);assert.equal(detailBody.textPromptOnly,mode==="text"?true:undefined);assert.equal(listBody.words[0].examples,undefined);
      assert.equal(listBody.scopeRevision,"11111111-1111-4111-8111-111111111111");assert.equal(detailBody.scopeRevision,listBody.scopeRevision);
      assert.equal(detailBody.targetLanguage,learning==="zh-en"?"en":"ja");assert.equal(detailBody.imageUrl,`https://example.test/${destination}.webp`);
    }
    practiceMode="text";
    const unauthorized=await handler(new Request("https://example.test/api/words?regionalProjection=1&destination=japan&learning=zh-en",{headers:{"x-fixture-principal":"account-b"}}));assert.equal(unauthorized?.status,503);
    const reqA=new Request("https://example.test/api/words?regionalProjection=1&destination=japan&learning=zh-en",{headers:{"x-fixture-principal":"account-a"}});
    wrongScope=true;assert.equal((await handler(reqA))?.status,503);wrongScope=false;
    for(const mutation of ["mainline","practice","pending","subject","scope","candidate"]){policyMutation=mutation;assert.equal((await handler(reqA))?.status,503);assert.equal((await handler(reqA,"p0-test-raw"))?.status,503);}policyMutation="";
    mainline=false;const excluded=await handler(reqA),preserved=await handler(reqA,"p0-test-raw");assert.equal((await excluded!.json()).total,0);assert.equal(preserved?.status,200);mainline=true;
    // The reviewed synthetic alias remains searchable after mainline exclusion.
    mainline=false;
    for(const destination of ["japan","australia"]) for(const learning of ["zh-en","zh-ja"]) {
      const q=new Request(`https://example.test/api/search?regionalProjection=1&destination=${destination}&learning=${learning}&q=synthetic-legacy-alias`,{headers:{"x-fixture-principal":"account-a"}});
      const response=await search(q),body=await response!.json();
      assert.equal(response?.status,200);assert.equal(response?.headers.get("Cache-Control"),"no-store");assert.equal(response?.headers.get("Vercel-CDN-Cache-Control"),"no-store");
      assert.deepEqual(body.results.map((x:{id:string})=>x.id),["p0-test-raw"]);assert.equal(body.results[0].targetLanguage,learning==="zh-en"?"en":"ja");
    }
    const searchA=new Request("https://example.test/api/search?regionalProjection=1&destination=australia&learning=zh-en&q=synthetic-legacy-alias",{headers:{"x-fixture-principal":"account-a"}});
    for(const mutation of ["mainline","practice","pending","subject","scope","candidate"]){policyMutation=mutation;assert.equal((await search(searchA))?.status,503);}policyMutation="";
    removeSearchApproval=true;assert.equal((await search(searchA))?.status,503);removeSearchApproval=false;
    searchWrongSubject=true;assert.equal((await search(searchA))?.status,503);searchWrongSubject=false;
    wrongScope=true;assert.equal((await search(searchA))?.status,503);wrongScope=false;
    const searchB=new Request(searchA.url,{headers:{"x-fixture-principal":"account-b"}});assert.equal((await search(searchB))?.status,503);
    mainline=true;
    removeAudio=true;const missing=await handler(new Request("https://example.test/api/words?regionalProjection=1&destination=japan&learning=zh-en",{headers:{"x-fixture-principal":"account-a"}}));assert.equal(missing?.status,503);
    await assert.rejects(() => getExplicitAtlasWordInputSnapshotUncached("p0-test-raw", "unknown", "zh-en"), /invalid explicit atlas scope/);
    await assert.rejects(() => getExplicitAtlasWordInputSnapshotUncached("missing", "japan", "zh-en"), /word unavailable/);
    await writer`DELETE FROM word_terms WHERE word_id = 'p0-test-raw' AND language = 'ja'`;
    for (const learning of ["zh-en", "zh-ja"]) await assert.rejects(() => getExplicitAtlasWordInputSnapshotUncached("p0-test-raw", "australia", learning), /bilingual terms unavailable/);
    await writer`INSERT INTO word_terms VALUES ('p0-test-raw','ja','電車',null,'でんしゃ',null)`;
    await writer`DELETE FROM word_terms WHERE word_id = 'p0-test-raw' AND language = 'en'`;
    for (const learning of ["zh-en", "zh-ja"]) await assert.rejects(() => getExplicitAtlasWordInputSnapshotUncached("p0-test-raw", "australia", learning), /bilingual terms unavailable/);
    await writer`INSERT INTO word_terms VALUES ('p0-test-raw','en','train','train',null,null)`;
    await writer`UPDATE word_example_translations SET translation = '' WHERE example_id = 1 AND language = 'ja'`;
    await assert.rejects(() => getExplicitAtlasWordInputSnapshotUncached("p0-test-raw", "japan", "zh-en"), /bilingual sentences unavailable/);
    await writer`UPDATE word_example_translations SET translation = '元の文。' WHERE example_id = 1 AND language = 'ja'`;
    for (const id of AUSTRALIAN_RENTAL_WORDS.filter((id) => id !== "share-house")) {
      await sql`INSERT INTO words (id,word,category,part_of_speech,pronunciation,image_url,status)
        VALUES (${id},${id},'australia-housing','noun','x','https://example.test/x.webp','published')`;
    }
    const disabled = await getExplicitAtlasRawEntriesUncached();
    assert.ok(disabled.every((entry: {word: {id: string}}) => !AUSTRALIAN_RENTAL_WORDS.includes(entry.word.id as typeof AUSTRALIAN_RENTAL_WORDS[number])));
    for (const id of AUSTRALIAN_RENTAL_WORDS) testVariants[id] = {visibility:"australia-only"};
    const ready = await getExplicitAtlasRawEntriesUncached();
    assert.equal(ready.filter((entry: {word: {id: string}}) => AUSTRALIAN_RENTAL_WORDS.includes(entry.word.id as typeof AUSTRALIAN_RENTAL_WORDS[number])).length, 6);
    await sql`UPDATE words SET status = 'draft' WHERE id = 'share-house'`;
    const incomplete = await getExplicitAtlasRawEntriesUncached();
    assert.ok(incomplete.every((entry: {word: {id: string}}) => !AUSTRALIAN_RENTAL_WORDS.includes(entry.word.id as typeof AUSTRALIAN_RENTAL_WORDS[number])));
    await sql`UPDATE words SET status = 'published' WHERE id = 'share-house'`;
    for (const id of AUSTRALIAN_RENTAL_WORDS) delete testVariants[id];
    await sql`UPDATE word_definitions SET definition = 'changed fresh definition' WHERE word_id = 'p0-test-raw' AND language = 'en'`;
    const second = await getExplicitAtlasRawEntriesUncached();
    assert.equal(second[0].word.englishDefinition, "changed fresh definition");
    assert.equal(first[0].word.englishDefinition, "original definition");
    for (let n = 0; n < 24; n++) {
      const id = `p0-snapshot-${n}`;
      await sql`INSERT INTO words (id,word,category,part_of_speech,pronunciation,image_url,status)
        VALUES (${id},${id},'transportation','noun','x','https://example.test/x.webp','published')`;
      await sql`INSERT INTO word_definitions VALUES (${id},'en','before concurrent update','A1',0)`;
    }
    const buckets = await sql`SELECT count(DISTINCT mod(abs(hashtext(id)),8))::int AS n FROM words WHERE id LIKE 'p0-snapshot-%'`;
    assert.ok(buckets[0].n > 1, "fixture spans multiple shards");
    enabledBarrier = true;
    const snapshot = await getExplicitAtlasRawEntriesUncached();
    enabledBarrier = false;
    assert.ok(snapshot.filter((entry: { word: { id: string } }) => entry.word.id.startsWith("p0-snapshot-")).every(
      (entry: { word: { englishDefinition: string } }) => entry.word.englishDefinition === "before concurrent update",
    ));
    const afterInput = await getExplicitAtlasWordInputSnapshotUncached("p0-test-raw", "australia", "zh-en");
    assert.equal(afterInput.terms.find((term: {language: string}) => term.language === "en").term, "new train");
    assert.equal(afterInput.terms.find((term: {language: string}) => term.language === "ja").term, "新電車");
    assert.equal(afterInput.spans.find((span: {sentence: string}) => span.sentence === "元の文。").glosses["zh-Hant"], "changed ja");
    const after = await getExplicitAtlasRawEntriesUncached();
    assert.ok(after.filter((entry: { word: { id: string } }) => entry.word.id.startsWith("p0-snapshot-")).every(
      (entry: { word: { englishDefinition: string } }) => entry.word.englishDefinition === "after concurrent update",
    ));
    // The same transaction must cover terms and annotations as well as raw
    // catalogue rows, even if another connection commits after shard 0.
    await writer`UPDATE word_terms SET term = 'train' WHERE word_id = 'p0-test-raw' AND language = 'en'`;
    await writer`UPDATE word_terms SET term = '電車' WHERE word_id = 'p0-test-raw' AND language = 'ja'`;
    await writer`UPDATE sentence_span_glosses SET gloss = '原本的' WHERE sentence_language = 'en' AND sentence = 'Original sentence.'`;
    await writer`UPDATE sentence_span_glosses SET gloss = '原本' WHERE sentence_language = 'ja' AND sentence = '元の文。'`;
    await writer`UPDATE words SET image_url = 'https://example.test/original.webp' WHERE id = 'p0-test-raw'`;
    await writer`UPDATE word_media SET url = 'https://example.test/word.mp3' WHERE word_id = 'p0-test-raw'`;
    await writer`UPDATE word_example_media SET url = 'https://example.test/old.mp3' WHERE example_id = 1`;
    enabledBarrier = true;
    const duringInput = await getExplicitAtlasWordInputSnapshotUncached("p0-test-raw", "japan", "zh-en");
    enabledBarrier = false;
    assert.equal(duringInput.terms.find((term: {language: string}) => term.language === "en").term, "train");
    assert.equal(duringInput.terms.find((term: {language: string}) => term.language === "ja").term, "電車");
    assert.equal(duringInput.spans.find((span: {sentence: string}) => span.sentence === "Original sentence.").glosses["zh-Hant"], "原本的");
    assert.equal(duringInput.spans.find((span: {sentence: string}) => span.sentence === "元の文。").glosses["zh-Hant"], "原本");
    assert.equal(duringInput.source.word.imageUrl, "https://example.test/original.webp");
    assert.equal(duringInput.source.word.audioUrls["en-US"], "https://example.test/word.mp3");
    assert.equal(duringInput.source.word.examples[0].audioUrls["en-US"], "https://example.test/old.mp3");
    assert.equal(duringInput.readyToPublish, false);
    const afterSecond = await getExplicitAtlasWordInputSnapshotUncached("p0-test-raw", "japan", "zh-en");
    assert.equal(afterSecond.terms.find((term: {language: string}) => term.language === "en").term, "new train");
    assert.equal(afterSecond.terms.find((term: {language: string}) => term.language === "ja").term, "新電車");
    assert.equal(afterSecond.spans.find((span: {sentence: string}) => span.sentence === "Original sentence.").glosses["zh-Hant"], "changed en");
    assert.equal(afterSecond.spans.find((span: {sentence: string}) => span.sentence === "元の文。").glosses["zh-Hant"], "changed ja");
    assert.equal(afterSecond.source.word.imageUrl, "https://example.test/new.webp");
    assert.equal(afterSecond.source.word.audioUrls["en-US"], "https://example.test/new-word.mp3");
    assert.equal(afterSecond.source.word.examples[0].audioUrls["en-US"], "https://example.test/new-example.mp3");
    await writer`DELETE FROM sentence_spans WHERE sentence_language = 'ja' AND sentence = '元の文。'`;
    for (const learning of ["zh-en", "zh-ja"]) await assert.rejects(() => getExplicitAtlasWordInputSnapshotUncached("p0-test-raw", "japan", learning), /bilingual spans unavailable/);
    await writer`INSERT INTO sentence_spans VALUES ('ja','元の文。','元',null,'noun','もと',null,0,1)`;
    await assert.rejects(() => getExplicitAtlasWordInputSnapshotUncached("p0-test-raw", "japan", "zh-ja"), /bilingual spans unavailable/);
    await writer`ALTER TABLE word_definitions RENAME TO unavailable_definitions`;
    await assert.rejects(() => getExplicitAtlasRawEntriesUncached(), /word_definitions/);
    enabled = false;
    await assert.rejects(() => getExplicitAtlasRawEntriesUncached(), /requires the database/);
  } finally {
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.end();
    await writer.end();
  }
});
