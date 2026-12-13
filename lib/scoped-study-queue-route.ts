import type { Sql, TransactionSql } from "postgres";
import { explicitAtlasNoStoreJson, parseExplicitAtlasScope } from "./explicit-atlas-scope";
import { withReviewedPracticeCuesSnapshot, type ReviewedCueInput } from "./reviewed-practice-cue";
import { readScopedQueueReleaseInTransaction } from "./scoped-queue-release";
import { readScopedDueInTransaction } from "./scoped-study-due";
import { readScopedChoiceCatalogInTransaction } from "./scoped-study-choice-catalog";
import { explicitPolicyDigest } from "./explicit-atlas-policy";
import { candidateWord } from "./distractors";
import { localChoiceCandidate, prepareChoiceCandidates, type ChoiceWord } from "./study-choices";
import { randomUUID } from "node:crypto";
import { signScopedAnswerGrant } from "./scoped-answer-token";
import { requireScopedSrsGeneration } from "./scoped-srs-generation";
import { ensureScopedSrsOwner } from "./scoped-srs-owner";
import { baselineAnswerDigest, currentBaselineItem, readScopedStudyBaseline, scopedStudyEntries } from "./scoped-study-baseline";
import { readAtlasBaselineDetails } from "./data";
import { cueContainsAnswer } from "./scoped-cue-text";

class StudyListRefused extends Error {
  constructor(readonly refusal:{status:number;error:string;upgradeTo?:string|null}) {
    super(refusal.error);
  }
}

/** Server dependencies; the production caller supplies authentication and the
 * database, never a client-provided release, entitlement, or candidate pool. */
export function createScopedStudyQueueRoute(deps: {enabled:()=>boolean; authenticatedSession:(req:Request)=>Promise<{subject:string;sessionId:string}|null>; sql:()=>Sql|null; answerSigningKey:()=>string; sessionActive:(tx:TransactionSql,subject:string,sessionId:string)=>Promise<boolean>; includePublishedBaseline?: boolean}) {
  return async function scopedStudyQueue(req:Request): Promise<Response|undefined> {
    const parsed = parseExplicitAtlasScope(req);
    if (parsed.kind === "legacy") return undefined;
    if (parsed.kind === "invalid") return explicitAtlasNoStoreJson({error:"invalid regional request"},400);
    try {
    if (!deps.enabled()) return explicitAtlasNoStoreJson({error:"regional projection unavailable"},503);
    const params = new URL(req.url).searchParams;
    // The explicit route handles official themes and owned word lists.
    // Other study sources retain their existing endpoints.
    const supported = new Set(["regionalProjection","destination","learning","lang","textPractice","limit","new","mode","category","decks","list"]);
    if ([...params.keys()].some(key=>!supported.has(key)) || params.get("textPractice") !== "1" ||
        ["limit","new","mode","category","decks","list"].some(key=>params.getAll(key).length>1)) return explicitAtlasNoStoreJson({error:"unsupported regional request"},400);
    const listId = params.get("list")?.trim().toLowerCase();
    if (listId && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(listId)) {
      return explicitAtlasNoStoreJson({error:"not_found"},404);
    }
    const categories=listId ? [] : [...new Set((params.get("category") ?? "").split(",").map(value=>value.trim()).filter(value=>value && value!=="all"))];
    if(categories.length>100 || categories.some(value=>!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) || value==="custom" || value==="community")) return explicitAtlasNoStoreJson({error:"unsupported regional request"},400);
    // Empty means the authoritative learning direction's deck; a conflicting
    // client filter is rejected, never broadened to another language.
    const decks=[...new Set((params.get("decks") ?? "").split(",").map(value=>value.trim()).filter(Boolean))];
    const requiredDeck=parsed.learning==="zh-ja"?"image-ja":"image-en";
    if(decks.some(deck=>deck!==requiredDeck)) return explicitAtlasNoStoreJson({error:"unsupported regional request"},400);
    const mode = params.get("mode") ?? "both";
    const limit = Number(params.get("limit") ?? "20"), newLimit = Number(params.get("new") ?? "10");
    if (!["new","review","both"].includes(mode) || !Number.isInteger(limit) || limit<1 || limit>100 || !Number.isInteger(newLimit) || newLimit<0 || newLimit>100) return explicitAtlasNoStoreJson({error:"invalid regional request"},400);
    const session = await deps.authenticatedSession(req);
    if (!session) return explicitAtlasNoStoreJson({error:"unauthorized"},401);
    const {subject,sessionId}=session;
    const sql = deps.sql();
    if (!sql) return explicitAtlasNoStoreJson({error:"regional projection unavailable"},503);
      if(req.signal.aborted) throw Error("request aborted");
      const readList = listId ? (await import("./word-lists/db")).readScopedStudyList : undefined;
      const language = parsed.learning === "zh-ja" ? "ja" : "en";
      const ownerId=await ensureScopedSrsOwner(sql,subject,()=>deps.enabled() && !req.signal.aborted,tx=>deps.sessionActive(tx,subject,sessionId));
      const result = await withReviewedPracticeCuesSnapshot(sql,subject,async rawTx => {
        const tx = rawTx as unknown as TransactionSql;
        if(!await deps.sessionActive(tx,subject,sessionId))throw Error("session unavailable");
        await requireScopedSrsGeneration(tx);
        const owner=await tx`SELECT owner_id::text AS owner_id FROM atlas_srs_owners WHERE user_id=${subject}::uuid`;
        if(owner.length!==1 || owner[0].owner_id!==ownerId)throw Error("SRS owner unavailable");
        const settings = await tx`SELECT revision::text AS revision FROM user_atlas_scope_settings
          WHERE user_id=${subject}::uuid AND destination=${parsed.destination} AND learning_direction=${parsed.learning}`;
        if(settings.length!==1) throw Error("scope unavailable");
        const scope={destination:parsed.destination,learning:parsed.learning,revision:settings[0].revision as string,ui:parsed.lang ?? "zh-Hant"};
        const release=await readScopedQueueReleaseInTransaction(tx,subject,scope);
        if (!release.entries.length) throw Error("release unavailable");
        const list = listId && readList ? await readList(tx,subject,language,listId,release.access) : undefined;
        if (list?.status !== undefined) throw new StudyListRefused(list);
        const wordIds = list?.wordIds;
        const pool=await readScopedChoiceCatalogInTransaction(tx,subject,scope,release.entries.map(e=>({wordId:e.word.id,category:e.word.category,reviewedHeadword:e.word.word})));
        const baseline = deps.includePublishedBaseline ? await readScopedStudyBaseline(tx,scope,release) : [];
        const baselineById = new Map(baseline.map(item => [item.card.id,item]));
        const due=await readScopedDueInTransaction(tx,subject,scope,scopedStudyEntries(release,baseline),
          {mode:mode as "new"|"review"|"both",limit,newLimit,categories,wordIds});
        const baselineDetailIds = due.flatMap(({row}) => baselineById.get(row.word_id)?.fallbackCue ? [row.word_id] : []);
        const details = await readAtlasBaselineDetails(tx,scope,[...new Set(baselineDetailIds)],false);
        const detailsById = new Map(details.map(word => [word.id,word]));
        const eventRows=await tx`SELECT card_id::text AS card_id,count(*)::text AS count FROM atlas_srs_card_events
          WHERE owner_id=${ownerId}::uuid AND card_id=ANY(${due.map(item=>item.row.id)}::bigint[]) GROUP BY card_id`;
        const wordEventRows=await tx`SELECT word_id,count(*)::text AS count FROM atlas_srs_word_events
          WHERE owner_id=${ownerId}::uuid AND target_language=${language} AND word_id=ANY(${due.map(item=>item.row.word_id)}::text[]) GROUP BY word_id`;
        const resetRows=await tx`SELECT count(*)::text AS count FROM atlas_srs_reset_events WHERE owner_id=${ownerId}::uuid`;
        const cardEvents=Object.fromEntries(eventRows.map(row=>[row.card_id,String(row.count)]));
        const wordEvents=Object.fromEntries(wordEventRows.map(row=>[row.word_id,String(row.count)]));
        const resetEvents=String(resetRows[0].count);
        const byId=new Map(release.entries.map(entry=>[entry.word.id,entry]));
        const poolById=new Map(pool.pool.map(entry=>[entry.wordId,entry]));
        const cueIds=new Set<string>();
        const inputs:ReviewedCueInput[]=[];
        for(const item of due){
          if(baselineById.has(item.row.word_id)) continue;
          const entry=byId.get(item.row.word_id), answer=poolById.get(item.row.word_id);
          if(!entry || !answer)throw Error("queue unavailable");
          // Even an image-practice item needs a reviewed text fallback when
          // the listening image pool cannot be verified on the device.
          if(!cueIds.has(entry.word.id)){
            cueIds.add(entry.word.id);
            inputs.push({subjectId:subject,scopeRevision:scope.revision,destination:scope.destination,learning:scope.learning,ui:scope.ui,wordId:entry.word.id,
              candidateSha256:entry.candidateSha256,answerSetSha256:explicitPolicyDigest({label:answer.back,aliases:answer.exclusions ?? []}),choicePoolSha256:pool.sha256});
          }
        }
        return {inputs,value:{scope,release,due,pool,byId,poolById,baseline,baselineById,detailsById,cueIds:[...cueIds],cardEvents,wordEvents,resetEvents,wordIds}};
      });
      const {scope,release,due,pool,byId,poolById,baseline,baselineById,detailsById,cueIds,cardEvents,wordEvents,resetEvents,wordIds}=result.value;
      const cues=new Map(cueIds.map((id,i)=>[id,result.reviewedCues[i].cue]));
      const cueRevisionsByWord=new Map(cueIds.map((id,i)=>[id,result.reviewedCues[i].revision]));
      const baselineChoices = [...baseline.map(item => item.answer),...pool.pool.map(candidateWord)];
      const signingKey = deps.answerSigningKey();
      const queue=due.map(({row,isReview})=>{
        const baselineItem = baselineById.get(row.word_id);
        const issuer = (cueRevision:string,baselineWordSha256?:string) => signScopedAnswerGrant({
          v:1,subject,sessionId,destination:scope.destination,learning:scope.learning,ui:scope.ui,scopeRevision:scope.revision,
          releaseRevision:release.revision,cueRevision,grantId:randomUUID(),cardId:row.id,wordId:row.word_id,
          ownerId,cardEvents:cardEvents[String(row.id)] ?? "0",wordEvents:wordEvents[row.word_id] ?? "0",
          resetEvents,expiresAt:Date.now()+7*86400000,...(baselineWordSha256 ? {baselineWordSha256} : {}),
        },signingKey);
        const state = isReview ? {user_id:subject,card_id:row.card_id,status:row.status,interval_days:row.interval_days,
          next_review_at:row.next_review_at, review_count:row.review_count,mistake_count:row.mistake_count,
          last_rating:row.last_rating,last_reviewed_at:row.last_reviewed_at} : null;
        const card = {id:row.id,word_id:row.word_id,card_type:row.card_type,explanation:null,
          tags:row.tags ?? [],deck_key:row.deck_key};
        if (baselineItem) {
          const checked = currentBaselineItem(baselineItem,baselineChoices);
          if (!checked) throw Error("published study choices unavailable");
          const {card:word,fallbackCue} = baselineItem;
          const detail = detailsById.get(word.id);
          return {card:{...card,front:checked.textPromptOnly ? checked.prompt : row.front,back:word.word},state,
            word:{id:word.id,word:word.word,chinese:checked.prompt,image_url:word.imageUrl,target_language:word.targetLanguage,
              pronunciation:word.pronunciation,reading:word.reading,readingSegments:word.readingSegments,
              category:word.category,
              ...(checked.textPromptOnly ? {text_prompt_only:true} : {})},
            choices:[word.word,...checked.choices.map(choice => choice.label)],choiceCandidates:checked.choices,
            reviewedChoicesOnly:true,reviewedTextFallbackCue:fallbackCue,publishedBaseline:true,
            scopedAnswerGrant:issuer(release.revision,baselineAnswerDigest(word)),
            examples:(detail?.examples ?? []).map(example=>({sentence:example.target ?? example.en,
              cefrLevel:example.cefrLevel ?? null,audioUrls:example.audioUrls}))};
        }
        const entry=byId.get(row.word_id)!, word=entry.word, answer=poolById.get(word.id)!;
        const fallbackCue=cues.get(word.id);
        if(!fallbackCue || !/[\p{L}\p{N}]/u.test(fallbackCue) || cueContainsAnswer(fallbackCue,[word.word,...(word.alsoKnownAs ?? []),...(answer.exclusions ?? [])])) throw Error("cue unavailable");
        const prompt=entry.practiceMode==="text" ? fallbackCue : word.chinese;
        if(!prompt)throw Error("cue unavailable");
        const target:ChoiceWord={...candidateWord(answer),gloss:prompt};
        const candidates=prepareChoiceCandidates(target,pool.pool.filter(other=>other.wordId!==word.id).map(other=>({...localChoiceCandidate(target,candidateWord(other)),tier:1})));
        if(candidates.length<3)throw Error("choices unavailable");
        const safeCandidates=candidates.slice(0,3);
        return {card:{...card,front:entry.practiceMode==="text"?prompt:row.front,back:word.word},state,
          word:{id:word.id,word:word.word,chinese:prompt,image_url:word.imageUrl,pronunciation:word.pronunciation,reading:word.reading,
            target_language:scope.learning==="zh-ja"?"ja":"en",category:word.category,...(entry.practiceMode==="text"?{text_prompt_only:true}:{})},
          choices:[word.word,...safeCandidates.map(c=>c.label)],choiceCandidates:safeCandidates,reviewedChoicesOnly:true,reviewedTextFallbackCue:fallbackCue,
          scopedAnswerGrant:issuer(cueRevisionsByWord.get(word.id)!),
          examples:word.examples.map(e=>({sentence:e.target ?? e.en,cefrLevel:e.cefrLevel ?? null,audioUrls:e.audioUrls,mentionedWordIds:e.mentionedWordIds}))};
      });
      // A repeatable-read snapshot can legitimately finish after a scope
      // change. Recheck on a fresh read; clients must also discard an old
      // revision if the scope changes after this check.
      await sql.begin(async tx=>{
        await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
        if(!await deps.sessionActive(tx,subject,sessionId))throw Error("session unavailable");
        const owner=await tx`SELECT owner_id::text AS owner_id FROM atlas_srs_owners WHERE user_id=${subject}::uuid`;
        if(owner.length!==1 || owner[0].owner_id!==ownerId)throw Error("SRS owner unavailable");
        const freshRelease=await readScopedQueueReleaseInTransaction(tx,subject,scope);
        if (listId && readList) {
          const list = await readList(tx,subject,language,listId,freshRelease.access);
          if (list.status !== undefined) throw new StudyListRefused(list);
          if (JSON.stringify(list.wordIds)!==JSON.stringify(wordIds)) throw Error("word list changed");
        }
        if(freshRelease.revision!==release.revision ||
           JSON.stringify(freshRelease.entries.map(e=>[e.word.id,e.candidateSha256,e.mainline,e.practiceMode])) !==
             JSON.stringify(release.entries.map(e=>[e.word.id,e.candidateSha256,e.mainline,e.practiceMode]))) throw Error("release changed");
        const freshPool=await readScopedChoiceCatalogInTransaction(tx,subject,scope,freshRelease.entries.map(e=>({wordId:e.word.id,category:e.word.category,reviewedHeadword:e.word.word})));
        if(freshPool.sha256!==pool.sha256)throw Error("pool changed");
        if (due.some(item=>baselineById.has(item.row.word_id))) {
          const freshBaseline = await readScopedStudyBaseline(tx,scope,freshRelease);
          if (explicitPolicyDigest(freshBaseline)!==explicitPolicyDigest(baseline)) throw Error("published study pool changed");
        }
        const cueRevisions=result.reviewedCues.map(cue=>cue.revision);
        if(cueRevisions.length){
          const active=await tx`SELECT revision::text AS revision FROM atlas_reviewed_practice_cues WHERE revision=ANY(${cueRevisions}::uuid[]) AND revoked_at IS NULL`;
          if(active.length!==cueRevisions.length)throw Error("cue revoked");
        }
      });
      if(!deps.enabled() || req.signal.aborted) throw Error("scope changed");
      return explicitAtlasNoStoreJson({queue,scopeRevision:scope.revision});
    } catch (error) {
      if (error instanceof StudyListRefused) {
        const {status,...body}=error.refusal;
        return explicitAtlasNoStoreJson(body,status);
      }
      return explicitAtlasNoStoreJson({error:"regional projection unavailable"},503);
    }
  };
}
