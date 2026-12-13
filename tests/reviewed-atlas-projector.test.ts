import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { projectReviewedAtlasWord, type ReviewedAtlasCandidate, type ReviewedAtlasRegistry } from "../lib/reviewed-atlas-projector";
import type { GlossSpanRow, Word } from "../types";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const fileHash = "a".repeat(64);
const reviewed = (name: string) => ({url: `https://assets.example.test/${name}`, fileSha256: fileHash, reviewed: true as const});
const audio = (source: string) => Object.fromEntries(["en-US", "en-GB", "en-AU", "ja-JP"].map((locale) => [locale, {
  ...reviewed(`${locale}-${sha(source)}.mp3`), fileSha256: sha(`${locale}:${source}`), sourceTextSha256: sha(source),
}]));
const spans = (a: string, separator: string, b: string, japanese = false): GlossSpanRow[] => [
  {text:a,glosses:{"zh-Hant":"甲",en:"first",ja:"一"},
    ...(japanese ? {reading:"ばす",wordId:"test-bus"} : {wordId:a === "Clean" ? "test-clean" : "test-blue"})},
  {text:separator,glosses:{}},
  {text:b,glosses:{"zh-Hant":"乙",en:"second",ja:"二"},
    ...(japanese ? {reading:b === "乗る" ? "のる" : "みる"} : {wordId:"test-bus"})},
];
const textSpans = (index = 0) => index === 0
  ? {en:spans("Clean", " ", "bus"), ja:spans("バス", "を", "見る", true)}
  : {en:spans("Blue", " ", "bus"), ja:spans("バス", "に", "乗る", true)};
const texts = (index = 0) => index === 0
  ? {en:"Clean bus", ja:"バスを見る", "zh-Hant":"乾淨的巴士"}
  : {en:"Blue bus", ja:"バスに乗る", "zh-Hant":"藍色巴士"};
const catalogue: ReviewedAtlasRegistry["mentionCatalogue"] = {
  en: {"test-bus":{terms:["bus"],status:"published",reviewDestinations:["japan","australia"]},
       "test-clean":{terms:["clean"],status:"published",reviewDestinations:["japan","australia"]},
       "test-blue":{terms:["blue"],status:"published",reviewDestinations:["japan","australia"]}},
  ja: {"test-bus":{terms:["バス"],status:"published",reviewDestinations:["japan","australia"]}},
};
function mentionEvidence(sentence: string, wordSpans: GlossSpanRow[]) {
  return {reviewed:true as const,sourceTextSha256:sha(sentence),spansSha256:sha(JSON.stringify(wordSpans)),
    reviewSha256:"c".repeat(64),wordIds:[...new Set(wordSpans.flatMap((span)=>span.wordId ? [span.wordId] : []))].sort()};
}
function makeBase(learning: "zh-en" | "zh-ja"): Word {
  return { id:"test-bus", word:learning === "zh-en" ? "bus" : "バス", chinese:"巴士", category:"transportation",
    partOfSpeech:"noun", pronunciation:"test", targetLanguage:learning === "zh-en" ? "en" : "ja",
    status:"published", imageUrl:"https://assets.example.test/base.webp", definitions:[], tags:["untouched"], relations:[],
    audioUrl:"https://assets.example.test/stale-headword.mp3", audioUrls:{"en-US":"https://assets.example.test/stale-headword.mp3"},
    examples:[0,1].map((sortOrder) => ({en:"outdated",zh:"舊句",translations:{zh:"舊句",ja:"旧文"},sortOrder,
      audioUrls:{"en-US":"https://assets.example.test/old.mp3"}})) };
}
function makeCase(destination: "japan" | "australia", learning: "zh-en" | "zh-ja", ui: "zh-Hant" | "zh-Hans" | "en" | "ja" = "zh-Hant") {
  const base = makeBase(learning);
  const target = learning === "zh-en" ? "en" : "ja";
  const candidate: ReviewedAtlasCandidate = { id:base.id, destination, learning, ui,
    baseSha256:sha(JSON.stringify(base)),contentReviewSha256:"b".repeat(64),
    mentionCatalogueSha256:sha(JSON.stringify(catalogue)),image:reviewed("image.webp"),
    headwordAudio:audio(base.word),headwordGloss:{en:"bus",ja:"バス","zh-Hant":"巴士"},
    explanation:texts(),definition:{...texts(),spans:textSpans()},
    examples:[0,1].map((sortOrder)=>{const value=texts(sortOrder);const words=textSpans(sortOrder);return {...value,sortOrder,
      cefrLevel:sortOrder === 0 ? "A1" : "B1", spans:words,audio:audio(value[target]),
      mentions:{en:mentionEvidence(value.en,words.en),ja:mentionEvidence(value.ja,words.ja)}};}) };
  return {base,candidate,scope:{destination,learning,ui},access:{subjectId:"test-user",wordId:base.id,destination,learning,allowed:true as const}};
}
function approved(candidate: ReviewedAtlasCandidate): ReviewedAtlasRegistry {
  return {enabled:true,approvedCandidateSha256:new Set([sha(JSON.stringify(candidate))]),mentionCatalogue:catalogue,
    reviewPool:{subjectId:"test-user",destination:candidate.destination,learning:candidate.learning,
      wordIds:candidate.learning === "zh-en" ? ["test-bus","test-clean","test-blue"] : ["test-bus"],
      sourceSnapshotSha256:"d".repeat(64)}};
}

test("four scoped combinations project full reviewed Word data without mutating base", () => {
  for (const destination of ["japan","australia"] as const) for (const learning of ["zh-en","zh-ja"] as const)
    for (const ui of ["zh-Hant","zh-Hans","en","ja"] as const) {
    const c=makeCase(destination,learning,ui); const saved=structuredClone(c.base);
    const result=projectReviewedAtlasWord(c.base,c.scope,approved(c.candidate),c.candidate,c.access);
    assert.deepEqual(c.base,saved);
    assert.equal(result.id,c.base.id); assert.deepEqual(result.tags,["untouched"]);
    assert.equal(result.imageUrl,c.candidate.image.url);
    assert.equal(result.targetDefinition,learning === "zh-en" ? "Clean bus" : "バスを見る");
    const displayedDefinition = {"zh-Hant":"乾淨的巴士","zh-Hans":"干净的巴士",en:"Clean bus",ja:"バスを見る"}[ui];
    assert.deepEqual(result.definitions,[{language:ui === "en" || ui === "ja" ? ui : "zh",definition:displayedDefinition,sortOrder:0}]);
    assert.equal(result.examples.length,2); assert.equal(result.examples[0].target,result.targetDefinition);
    assert.equal(result.examples[0].zh,displayedDefinition === result.targetDefinition ? "" : displayedDefinition);
    assert.equal(result.examples[0].spans?.map((s)=>s.text).join(""),result.examples[0].target);
    assert.deepEqual((result.examples[0] as typeof result.examples[0] & {mentionedWordIds:string[]}).mentionedWordIds,
      learning === "zh-en" ? ["test-bus","test-clean"] : ["test-bus"]);
    assert.notEqual(result.examples[0].audioUrls?.["en-US"],"https://assets.example.test/old.mp3");
    assert.ok(!JSON.stringify(result).includes("stale-headword.mp3"));
    assert.ok(!JSON.stringify(result).includes("old.mp3"));
    if (learning === "zh-en" && destination === "australia") assert.ok(result.examples[0].audioUrls?.["en-AU"]);
    if (learning === "zh-en" && destination === "japan") assert.equal(result.examples[0].audioUrls?.["en-AU"],undefined);
    if (learning === "zh-ja") {assert.equal(result.examples[0].en,""); assert.deepEqual(Object.keys(result.examples[0].audioUrls!),["ja-JP"]);}
  }
});

test("a reviewed Japanese bank-counter phrase counts as a queue mention without changing clickable spans", () => {
  for (const learning of ["zh-en", "zh-ja"] as const) {
    const c = makeCase("australia", learning);
    const example = c.candidate.examples[1];
    example.ja = "銀行の窓口で聞く";
    example.spans.ja = [
      {text:"銀行", reading:"ぎんこう", glosses:{"zh-Hant":"銀行",en:"bank",ja:"金融機関"}, wordId:"bank"},
      {text:"の", glosses:{}},
      {text:"窓口", reading:"まどぐち", glosses:{"zh-Hant":"櫃台",en:"counter",ja:"受付"}},
      {text:"で", glosses:{}},
      {text:"聞く", reading:"きく", glosses:{"zh-Hant":"詢問",en:"ask",ja:"質問する"}},
    ];
    if (learning === "zh-ja") example.audio = audio(example.ja);
    example.mentions.ja = {
      ...mentionEvidence(example.ja, example.spans.ja),
      wordIds:["bank", c.base.id],
      ownerGroup:{start:0, end:2, term:"銀行窓口"},
    };
    const regionalCatalogue: ReviewedAtlasRegistry["mentionCatalogue"] = {
      en: catalogue.en,
      ja: {
        [c.base.id]: { ...catalogue.ja[c.base.id], terms:["バス", "銀行窓口"] },
        bank: {terms:["銀行"],status:"published",reviewDestinations:["australia"]},
      },
    };
    c.candidate.mentionCatalogueSha256 = sha(JSON.stringify(regionalCatalogue));
    const registry = () => ({...approved(c.candidate), mentionCatalogue:regionalCatalogue});
    const projected = projectReviewedAtlasWord(c.base,c.scope,registry(),c.candidate,c.access);
    if (learning === "zh-ja") {
      assert.deepEqual(projected.examples[1].mentionedWordIds, ["bank", c.base.id]);
      assert.deepEqual(projected.examples[1].spans?.slice(0,3).map((span) => span.wordId), ["bank",undefined,undefined]);
    }
    example.mentions.ja.ownerGroup = {start:0, end:2, term:"バス"};
    assert.throws(() => projectReviewedAtlasWord(c.base,c.scope,registry(),c.candidate,c.access), /reviewed mentions unavailable/);
  }
});

test("an exact inner owner phrase preserves the existing tap and excludes the owner from choices", () => {
  const c = makeCase("australia", "zh-en");
  const example = c.candidate.examples[1];
  const applyPhrase = (surface: string, startOffset: number) => {
    const spans = example.spans.en;
    spans[2] = {text:surface,glosses:{"zh-Hant":"機場巴士",en:"airport bus",ja:"空港バス"}};
    example.en = spans.map(span=>span.text).join("");
    example.audio = audio(example.en);
    example.mentions.en = {...mentionEvidence(example.en, spans),wordIds:["test-blue","test-bus"],
      ownerGroup:{start:2,end:2,startOffset,term:"bus"}};
  };
  applyPhrase("airport bus", 8);
  const projected = projectReviewedAtlasWord(c.base,c.scope,approved(c.candidate),c.candidate,c.access);
  assert.deepEqual(projected.examples[1].mentionedWordIds,["test-blue","test-bus"]);
  assert.equal(projected.examples[1].spans?.[2]?.text,"airport bus");
  assert.equal(projected.examples[1].spans?.[2]?.wordId,undefined);
  applyPhrase("minibus", 4);
  assert.throws(()=>projectReviewedAtlasWord(c.base,c.scope,approved(c.candidate),c.candidate,c.access),/reviewed mentions unavailable/);
});

test("a reviewed owner homograph keeps the intended link and excludes both identical labels", () => {
  const c = makeCase("australia","zh-ja");
  const homographs = {
    ...catalogue,
    ja:{...catalogue.ja,"alternate-bus":{...catalogue.ja["test-bus"]}},
  };
  c.candidate.mentionCatalogueSha256 = sha(JSON.stringify(homographs));
  for (const example of c.candidate.examples) {
    example.mentions.ja.ownerHomograph = {spanIndex:0,otherWordIds:["alternate-bus"]};
    example.mentions.ja.wordIds = ["alternate-bus","test-bus"];
  }
  const registry = () => ({...approved(c.candidate),mentionCatalogue:homographs});
  const projected = projectReviewedAtlasWord(c.base,c.scope,registry(),c.candidate,c.access);
  assert.deepEqual(projected.examples[0].mentionedWordIds,["alternate-bus","test-bus"]);
  assert.equal(projected.examples[0].spans?.[0]?.wordId,"test-bus");
  c.candidate.examples[0].mentions.ja.ownerHomograph!.otherWordIds = [];
  assert.throws(()=>projectReviewedAtlasWord(c.base,c.scope,registry(),c.candidate,c.access),/reviewed mentions unavailable/);
});

test("a reviewed non-owner homograph keeps its contextual link and excludes both meanings", () => {
  const c=makeCase("australia","zh-en");
  const homographs={...catalogue,en:{...catalogue.en,"other-blue":{...catalogue.en["test-blue"]}}};
  c.candidate.mentionCatalogueSha256=sha(JSON.stringify(homographs));
  const evidence=c.candidate.examples[1].mentions.en;
  evidence.contextualHomograph={spanIndex:0,wordId:"test-blue",otherWordIds:["other-blue"]};
  evidence.wordIds=["other-blue","test-blue","test-bus"];
  const registry=()=>({...approved(c.candidate),mentionCatalogue:homographs});
  const projected=projectReviewedAtlasWord(c.base,c.scope,registry(),c.candidate,c.access);
  assert.deepEqual(projected.examples[1].mentionedWordIds,["other-blue","test-blue","test-bus"]);
  assert.equal(projected.examples[1].spans?.[0]?.wordId,"test-blue");
  evidence.contextualHomograph.wordId="other-blue";
  assert.throws(()=>projectReviewedAtlasWord(c.base,c.scope,registry(),c.candidate,c.access),/reviewed mentions unavailable/);
});

test("synthetic candidate digest binds licence image hash and independently authored simplified copy", () => {
  // The actual staged licence image hash and v6 copy are used as source data;
  // base, access, the approval and the rest of the content are synthetic.
  const cases = [
    {ui:"zh-Hant" as const, expected:"證明持有人獲准駕駛指定車輛的證件；圖為非特定州的示意，適用條件依核發地與車種而異。"},
    {ui:"zh-Hans" as const, expected:"证明持有人获准驾驶指定车辆的证件；图为非特定州的示意，适用条件因签发地区和车型而异。"},
  ];
  for (const learning of ["zh-en", "zh-ja"] as const) for (const {ui, expected} of cases) {
    const c = makeCase("australia", learning, ui);
    c.candidate.image.fileSha256 = "beb1f1497ab0c562af93c10f6573cf1a6477a8268e5d35ebedf7c619df22315f";
    c.candidate.explanation = {
      en:"A document showing that its holder is permitted to drive specified vehicles. The illustration is generic; conditions depend on the issuing jurisdiction and vehicle type.",
      ja:"指定された種類の車両を運転する資格を示す証明書。図は特定の州を示さない概念図で、条件は発行地域や車種により異なる。",
      "zh-Hant":"證明持有人獲准駕駛指定車輛的證件；圖為非特定州的示意，適用條件依核發地與車種而異。",
      "zh-Hans":"证明持有人获准驾驶指定车辆的证件；图为非特定州的示意，适用条件因签发地区和车型而异。",
    };
    const registry = approved(c.candidate);
    const out = projectReviewedAtlasWord(c.base,c.scope,registry,c.candidate,c.access);
    assert.equal(out.chineseDefinition, expected);
    assert.equal(out.imageUrl, c.candidate.image.url);
    for (const mutate of [
      (candidate: ReviewedAtlasCandidate) => {candidate.image.fileSha256 = "b".repeat(64);},
      (candidate: ReviewedAtlasCandidate) => {candidate.explanation["zh-Hans"] = "不相符的替換說明";},
    ]) {
      const changed = structuredClone(c.candidate); mutate(changed);
      assert.throws(() => projectReviewedAtlasWord(c.base,c.scope,registry,changed,c.access), /reviewed projection unavailable/);
    }
  }
});

test("missing simplified copy falls back to conversion; an explicit blank is rejected", () => {
  const c = makeCase("australia", "zh-en", "zh-Hans");
  assert.equal(projectReviewedAtlasWord(c.base,c.scope,approved(c.candidate),c.candidate,c.access).chineseDefinition,"干净的巴士");
  c.candidate.explanation["zh-Hans"] = "  ";
  assert.throws(() => projectReviewedAtlasWord(c.base,c.scope,approved(c.candidate),c.candidate,c.access), /reviewed text unavailable/);
});

test("approved simplified headword, definition and example are preserved independently", () => {
  for (const learning of ["zh-en", "zh-ja"] as const) {
    const c=makeCase("australia",learning,"zh-Hans");
    c.candidate.headwordGloss["zh-Hans"]="候选词头";
    c.candidate.definition["zh-Hans"]="候选释义";
    c.candidate.examples[0]["zh-Hans"]="候选例句";
    const result=projectReviewedAtlasWord(c.base,c.scope,approved(c.candidate),c.candidate,c.access);
    assert.equal(result.chinese,"候选词头");
    assert.equal(result.definitions[0].definition,"候选释义");
    assert.equal(result.examples[0].zh,"候选例句");
    // `zh` is the display gloss for this request; translations keeps the
    // language-keyed source (zh-Hant), as in localizeWord and the raw schema.
    assert.equal(result.examples[0].translations.zh,"乾淨的巴士");
    assert.equal(result.examples[0].translations.ja,"バスを見る");
  }
});

test("reviewed simplified definition and example glosses override conversion only when supplied", () => {
  for (const learning of ["zh-en", "zh-ja"] as const) {
    const c=makeCase("australia",learning,"zh-Hans");
    const target=learning === "zh-en" ? "en" : "ja";
    c.candidate.definition.spans[target][0].glosses["zh-Hans"]="审定释义词";
    const sentence=c.candidate.examples[0];
    sentence.spans[target][0].glosses["zh-Hans"]="审定例句词";
    sentence.mentions[target]=mentionEvidence(sentence[target],sentence.spans[target]);
    const result=projectReviewedAtlasWord(c.base,c.scope,approved(c.candidate),c.candidate,c.access);
    assert.equal(result.targetDefinitionSpans?.[0].gloss,"审定释义词");
    assert.equal(result.examples[0].spans?.[0].gloss,"审定例句词");
    assert.equal(result.examples[0].spans?.[2].gloss,"乙");
    c.candidate.definition.spans[target][0].glosses["zh-Hans"]="";
    assert.throws(()=>projectReviewedAtlasWord(c.base,c.scope,approved(c.candidate),c.candidate,c.access),/reviewed spans unavailable/);
  }
});

test("synthetic candidate digests bind passport and ticket hashes with v6 copy", () => {
  const cases = [
    {image:"de35a9a3d8432dc303e847934115d863e8f75a598ee1b4cd2c28cb57d709fb27",
      en:"A government-issued travel document that establishes its holder's identity and nationality for international travel. The illustration is generic and does not represent a particular country.",
      ja:"政府が発行し、海外渡航時に所持者の身元や国籍を示す渡航書類。図は一般的な例であり、特定の国を表すものではない。",
      hant:"政府核發、在國際旅行時證明持有人身分與國籍的旅行文件；圖為通用示意，不代表特定國家。",
      hans:"政府签发、在国际旅行时证明持有人身份与国籍的旅行证件；图片为通用示意，不代表特定国家。"},
    {image:"3d74ad164908ce1742c8adf5b1b2ffd73fc0652387488746594ff3040bcaf340",
      en:"A ticket that permits a passenger to travel by train. The illustration is generic; appearance and use vary by region and ticket type.",
      ja:"鉄道に乗車するためのきっぷ。図は一般的な例で、外観や使い方は地域や券種により異なる。",
      hant:"允許乘客搭乘火車的票券；圖為通用示意，外觀與使用方式依地區及票種而異。",
      hans:"允许乘客搭乘火车的票券；图片为通用示意，外观与使用方式因地区及票种而异。"},
  ];
  for (const learning of ["zh-en", "zh-ja"] as const) for (const item of cases) {
    const c=makeCase("australia",learning,"zh-Hans");
    c.candidate.image.fileSha256=item.image;
    c.candidate.explanation={en:item.en,ja:item.ja,"zh-Hant":item.hant,"zh-Hans":item.hans};
    const registry=approved(c.candidate);
    const output=projectReviewedAtlasWord(c.base,c.scope,registry,c.candidate,c.access);
    assert.equal(output.chineseDefinition,item.hans);
    for (const mutate of [
      (candidate: ReviewedAtlasCandidate) => { candidate.image.fileSha256="f".repeat(64); },
      (candidate: ReviewedAtlasCandidate) => { candidate.explanation["zh-Hans"]="不同圖文說明"; },
    ]) {
      const changed=structuredClone(c.candidate); mutate(changed);
      assert.throws(()=>projectReviewedAtlasWord(c.base,c.scope,registry,changed,c.access),/reviewed projection unavailable/);
    }
  }
});

test("registry, scope and source must all match without accepting a request as authorization", () => {
  const c=makeCase("japan","zh-en");
  assert.throws(()=>projectReviewedAtlasWord(c.base,c.scope,{...approved(c.candidate),enabled:false},c.candidate,c.access));
  assert.throws(()=>projectReviewedAtlasWord(c.base,c.scope,{...approved(c.candidate),approvedCandidateSha256:new Set()},c.candidate,c.access));
  assert.throws(()=>projectReviewedAtlasWord(c.base,{...c.scope,destination:"australia"},approved(c.candidate),c.candidate,c.access));
  assert.throws(()=>projectReviewedAtlasWord(c.base,{...c.scope,learning:"zh-ja"},approved(c.candidate),c.candidate,c.access));
  assert.throws(()=>projectReviewedAtlasWord({...c.base,chinese:"changed"},c.scope,approved(c.candidate),c.candidate,c.access));
  assert.throws(()=>projectReviewedAtlasWord(c.base,c.scope,approved(c.candidate),c.candidate,{...c.access,subjectId:""}));
  assert.throws(()=>projectReviewedAtlasWord(c.base,c.scope,approved(c.candidate),c.candidate,{...c.access,wordId:"other"}));
  assert.throws(()=>projectReviewedAtlasWord(c.base,c.scope,approved(c.candidate),c.candidate,{...c.access,destination:"australia"}));
  const tampered=structuredClone(c.candidate); tampered.examples[0].en="not approved";
  assert.throws(()=>projectReviewedAtlasWord(c.base,c.scope,approved(c.candidate),tampered,c.access));
});

test("unpublished or structurally unknown base fields are never projected", () => {
  for (const mutate of [
    (base: Word) => {base.status = "draft";},
    (base: Word) => {base.status = "archived";},
    (base: Word) => {Object.assign(base.examples[0], {audio_url:"https://assets.example.test/stale.mp3"});},
    (base: Word) => {Object.assign(base, {legacyAudioUrl:"https://assets.example.test/stale.mp3"});},
    (base: Word) => {Object.assign(base.examples[0], {unknownMetadata:"unreviewed"});},
  ]) {
    const c=makeCase("japan","zh-en"); mutate(c.base);
    c.candidate.baseSha256=sha(JSON.stringify(c.base));
    assert.throws(()=>projectReviewedAtlasWord(c.base,c.scope,approved(c.candidate),c.candidate,c.access));
  }
});

test("standalone function words, Japanese particles, and surrounding punctuation are not tappable", () => {
  for (const mutate of [
    (c: ReviewedAtlasCandidate) => {c.examples[0].spans.ja[1].glosses={"zh-Hant":"受詞",ja:"助詞",en:"particle"};},
    (c: ReviewedAtlasCandidate) => {c.examples[0].en="Clean in bus"; c.examples[0].spans.en[1].text="in";
      c.examples[0].spans.en.splice(1,0,{text:" ",glosses:{}}); c.examples[0].spans.en.splice(3,0,{text:" ",glosses:{}});
      c.examples[0].spans.en[2].glosses={"zh-Hant":"在",ja:"に",en:"in"};},
    (c: ReviewedAtlasCandidate) => {c.examples[0].en="Clean, bus"; c.examples[0].spans.en[0].text="Clean,";},
  ]) {
    const c=makeCase("japan","zh-en"); mutate(c.candidate);
    assert.throws(()=>projectReviewedAtlasWord(c.base,c.scope,approved(c.candidate),c.candidate,c.access), /reviewed spans unavailable/);
  }
});

test("incomplete spans, review, image, audio, or sentence metadata fail closed", () => {
  const mk=()=>makeCase("australia","zh-en");
  const cases:Array<(c: ReviewedAtlasCandidate)=>void>=[
    (c)=>{c.definition.spans.en=[];},
    (c)=>{c.definition.spans.ja[0].reading="";},
    (c)=>{c.examples[0]["zh-Hant"]="";},
    (c)=>{c.examples[0].spans.ja=[];},
    (c)=>{delete c.examples[0].spans.ja[0].glosses.en;},
    (c)=>{delete c.examples[0].spans.ja[0].reading;},
    (c)=>{c.examples[0].spans.ja[0].reading="cat";},
    (c)=>{c.examples[0].spans.ja[0].reading="ー";},
    (c)=>{c.examples[0].spans.ja[2].reading="み";},
    (c)=>{c.examples[0].spans.en[1].glosses={"zh-Hant":"空格",ja:"空白",en:"space"};},
    (c)=>{c.examples[0].spans.en[0].text="altered";},
    (c)=>{delete c.examples[0].audio["en-AU"];},
    (c)=>{c.examples[0].audio["en-US"].sourceTextSha256=sha("different sentence");},
    (c)=>{c.examples[1].audio["en-US"].url=c.examples[0].audio["en-US"].url;},
    (c)=>{c.examples[1].audio["en-US"].fileSha256=c.examples[0].audio["en-US"].fileSha256;},
    (c)=>{(c.examples[0].audio["en-GB"] as {reviewed:boolean}).reviewed=false;},
    (c)=>{c.headwordAudio["en-AU"].sourceTextSha256=sha("another word");},
    (c)=>{c.image.url="http://assets.example.test/image.webp";},
    (c)=>{c.image.fileSha256="not-a-hash";},
    (c)=>{(c.image as {reviewed:boolean}).reviewed=false;},
    (c)=>{c.contentReviewSha256="";},
    (c)=>{c.examples[1].en=c.examples[0].en;},
    (c)=>{c.examples[1].sortOrder=0;},
    (c)=>{c.examples[1].cefrLevel="A1";},
  ];
  for (const mutate of cases) { const c=mk(); mutate(c.candidate); const original=structuredClone(c.base);
    assert.throws(()=>projectReviewedAtlasWord(c.base,c.scope,approved(c.candidate),c.candidate,c.access));
    assert.deepEqual(c.base,original);
  }
});

test("new queue mentioned IDs replace stale base metadata from independently reviewed target spans", () => {
  for (const learning of ["zh-en","zh-ja"] as const) {
    const c=makeCase("australia",learning);
    Object.assign(c.base.examples[0],{mentionedWordIds:["stale-word"]});
    c.candidate.baseSha256=sha(JSON.stringify(c.base));
    const before=structuredClone(c.base);
    const projected=projectReviewedAtlasWord(c.base,c.scope,approved(c.candidate),c.candidate,c.access);
    assert.deepEqual((projected.examples[0] as typeof projected.examples[0] & {mentionedWordIds:string[]}).mentionedWordIds,
      learning === "zh-en" ? ["test-bus","test-clean"] : ["test-bus"]);
    assert.deepEqual((c.base.examples[0] as typeof c.base.examples[0] & {mentionedWordIds:string[]}).mentionedWordIds,["stale-word"]);
    assert.deepEqual(c.base,before);
  }
});

test("inflected word is matched only through its reviewed base form", () => {
  const c=makeCase("japan","zh-en");
  const e=c.candidate.examples[1];
  e.en="Blue buses"; e.spans.en[2].text="buses"; e.spans.en[2].baseForm="bus";
  e.audio=audio(e.en); e.mentions.en=mentionEvidence(e.en,e.spans.en);
  const result=projectReviewedAtlasWord(c.base,c.scope,approved(c.candidate),c.candidate,c.access);
  assert.deepEqual((result.examples[1] as typeof result.examples[1] & {mentionedWordIds:string[]}).mentionedWordIds,["test-blue","test-bus"]);
  e.spans.en[2].baseForm="cat"; e.mentions.en=mentionEvidence(e.en,e.spans.en);
  assert.throws(()=>projectReviewedAtlasWord(c.base,c.scope,approved(c.candidate),c.candidate,c.access),/reviewed mentions unavailable/);
});

test("missing, stale, unreviewed or contradictory mention evidence fails closed", () => {
  const mutations:Array<(c: ReviewedAtlasCandidate)=>void>=[
    (c)=>{delete (c.examples[0].mentions as Partial<typeof c.examples[0]["mentions"]>).en;},
    (c)=>{(c.examples[0].mentions.en as {reviewed:boolean}).reviewed=false;},
    (c)=>{c.examples[0].mentions.en.sourceTextSha256=sha("stale old sentence");},
    (c)=>{c.examples[0].mentions.en.spansSha256=sha("stale spans");},
    (c)=>{c.examples[0].mentions.en.reviewSha256="";},
    (c)=>{c.examples[0].mentions.en.wordIds=["stale-word","test-bus"];},
    (c)=>{c.examples[0].mentions.en.wordIds=["test-bus","test-bus"];},
    (c)=>{delete c.examples[0].spans.en[0].wordId;
      c.examples[0].mentions.en=mentionEvidence(c.examples[0].en,c.examples[0].spans.en);},
    (c)=>{delete c.examples[0].spans.en[2].wordId;
      c.examples[0].mentions.en=mentionEvidence(c.examples[0].en,c.examples[0].spans.en);},
    (c)=>{c.examples[0].spans.en[2].wordId="test-clean";
      c.examples[0].mentions.en=mentionEvidence(c.examples[0].en,c.examples[0].spans.en);},
    (c)=>{c.mentionCatalogueSha256=sha("different snapshot");},
  ];
  for (const mutate of mutations) {
    const c=makeCase("australia","zh-en");mutate(c.candidate);
    assert.throws(()=>projectReviewedAtlasWord(c.base,c.scope,approved(c.candidate),c.candidate,c.access));
  }
  const c=makeCase("australia","zh-en"); const restricted=structuredClone(catalogue);
  restricted.en["test-bus"].reviewDestinations=["japan"];
  c.candidate.mentionCatalogueSha256=sha(JSON.stringify(restricted));
  const registry={...approved(c.candidate),mentionCatalogue:restricted};
  assert.throws(()=>projectReviewedAtlasWord(c.base,c.scope,registry,c.candidate,c.access),/reviewed mentions unavailable/);
});

test("literal term hits cannot be hidden or redirected by an inconsistent base form", () => {
  for (const baseForm of ["bogus","bus"]) {
    const c=makeCase("japan","zh-en"); const e=c.candidate.examples[0];
    e.spans.en[0].baseForm=baseForm; delete e.spans.en[0].wordId;
    e.mentions.en=mentionEvidence(e.en,e.spans.en);
    assert.throws(()=>projectReviewedAtlasWord(c.base,c.scope,approved(c.candidate),c.candidate,c.access),/reviewed mentions unavailable/);
  }
  const c=makeCase("japan","zh-en");const e=c.candidate.examples[0];
  e.spans.en[0].baseForm="bus";e.spans.en[0].wordId="test-bus";
  e.mentions.en=mentionEvidence(e.en,e.spans.en);
  assert.throws(()=>projectReviewedAtlasWord(c.base,c.scope,approved(c.candidate),c.candidate,c.access),/reviewed mentions unavailable/);
});

test("eligible existing-review words remain in mention mapping even when excluded from the mainline", () => {
  const c=makeCase("australia","zh-en"); const terms=structuredClone(catalogue);
  terms.en["test-permit"]={terms:["permit"],status:"published",reviewDestinations:["australia"],mainlineExcluded:["australia"]};
  c.candidate.mentionCatalogueSha256=sha(JSON.stringify(terms));
  const e=c.candidate.examples[0]; e.en="Clean bus and permit";
  e.spans.en.push({text:" and ",glosses:{}},{text:"permit",wordId:"test-permit",glosses:{"zh-Hant":"許可證",en:"permit",ja:"許可証"}});
  e.mentions.en=mentionEvidence(e.en,e.spans.en); e.audio=audio(e.en);
  const registry={...approved(c.candidate),mentionCatalogue:terms,
    reviewPool:{...approved(c.candidate).reviewPool,wordIds:["test-bus","test-clean","test-blue","test-permit"]}};
  const result=projectReviewedAtlasWord(c.base,c.scope,registry,c.candidate,c.access);
  assert.deepEqual(result.examples[0].mentionedWordIds,["test-bus","test-clean","test-permit"]);
  const missing=structuredClone(terms); delete missing.en["test-permit"];
  c.candidate.mentionCatalogueSha256=sha(JSON.stringify(missing));
  assert.throws(()=>projectReviewedAtlasWord(c.base,c.scope,{...approved(c.candidate),mentionCatalogue:missing,
    reviewPool:registry.reviewPool},c.candidate,c.access),/reviewed mentions unavailable/);
});

test("review pool must be complete, scoped to the authorized subject and from a fixed source snapshot", () => {
  const c=makeCase("australia","zh-en"); const original=approved(c.candidate);
  const badPools=[
    {...original.reviewPool,subjectId:"other-account"},
    {...original.reviewPool,destination:"japan" as const},
    {...original.reviewPool,learning:"zh-ja" as const},
    {...original.reviewPool,sourceSnapshotSha256:"not-a-hash"},
    {...original.reviewPool,wordIds:["test-clean"]},
    {...original.reviewPool,wordIds:["test-bus","test-bus"]},
    {...original.reviewPool,wordIds:["test-bus","missing-known-review-word"]},
  ];
  for (const reviewPool of badPools) {
    assert.throws(()=>projectReviewedAtlasWord(c.base,c.scope,{...original,reviewPool},c.candidate,c.access));
  }
});
