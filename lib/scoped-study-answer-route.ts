import { createHash } from "node:crypto";
import type { Sql, TransactionSql } from "postgres";
import { explicitAtlasNoStoreJson } from "./explicit-atlas-scope";
import { readScopedQueueReleaseInTransaction } from "./scoped-queue-release";
import { hasScopedAnswerSigningKey, verifyScopedAnswerGrant } from "./scoped-answer-token";
import { applyAnswer, masteryLevel } from "./mastery";
import { humanizeInterval, schedule, type Rating, type Status } from "./srs";
import { requireScopedSrsGeneration } from "./scoped-srs-generation";
import { lockScopedEntitlements } from "./scoped-entitlement-lock";
import { baselineAnswerStillAvailable } from "./scoped-study-baseline";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ratings: Rating[] = ["重來", "困難", "穩定", "熟練"];

/** Scoped writes have their own route and never fall through to legacy. */
export function createScopedStudyAnswerRoute(deps: { enabled:()=>boolean; authenticatedSession:(req:Request)=>Promise<{subject:string;sessionId:string}|null>; sql:()=>Sql|null; secret:()=>string; lockSession:(tx:TransactionSql,subject:string,sessionId:string)=>Promise<boolean> }) {
  return async (req: Request): Promise<Response> => {
    try {
      if (!deps.enabled()) return explicitAtlasNoStoreJson({error:"regional answer unavailable"},503);
      const session=await deps.authenticatedSession(req);
      if (!session) return explicitAtlasNoStoreJson({error:"unauthorized"},401);
      const {subject,sessionId}=session;
      const body=await req.json().catch(()=>null) as {grant?:unknown; answerId?:unknown; rating?:unknown; activity?:unknown} | null;
      if (!body || Object.keys(body).some(k=>!["grant","answerId","rating","activity"].includes(k)) ||
          typeof body.answerId!=="string" || !uuid.test(body.answerId) || typeof body.rating!=="string" || !ratings.includes(body.rating as Rating) ||
          (body.activity!==undefined && body.activity!=="mcq" && body.activity!=="new_recognize")) {
        return explicitAtlasNoStoreJson({error:"invalid answer"},400);
      }
      const secret=deps.secret();
      if (!hasScopedAnswerSigningKey(secret)) throw Error("signing key unavailable");
      let grant;
      try { grant=verifyScopedAnswerGrant(body.grant,secret,Date.now(),true); } catch { return explicitAtlasNoStoreJson({error:"invalid grant"},403); }
      if (grant.subject !== subject || grant.sessionId !== sessionId) return explicitAtlasNoStoreJson({error:"invalid grant"},403);
      const sql=deps.sql(); if(!sql || req.signal.aborted) throw Error("unavailable");
      const rating=body.rating as Rating, answerId=body.answerId, activity=body.activity ?? "mcq";
      const digest=createHash("sha256").update(JSON.stringify({grant:body.grant,answerId,rating,activity})).digest("hex");
      const response=await sql.begin(async tx=>{
        await tx`SET TRANSACTION ISOLATION LEVEL READ COMMITTED`;
        await lockScopedEntitlements(tx,subject);
        if(!(await tx`SELECT pg_try_advisory_xact_lock(hashtextextended(${subject}, 642128)) AS locked`)[0].locked)throw Error("subject busy");
        if(!await deps.lockSession(tx,subject,sessionId))throw Error("session unavailable");
        if(!(await tx`SELECT pg_try_advisory_xact_lock(hashtextextended(${'atlas-answer:'+subject+':'+grant.grantId}, 642129)) AS locked`)[0].locked)throw Error("grant busy");
        const prior=await tx`SELECT request_sha256,response FROM atlas_scoped_answer_receipts WHERE subject_id=${subject}::uuid AND answer_id=${answerId}::uuid`;
        if(prior.length) {
          if(prior[0].request_sha256!==digest) throw Error("answer id conflict");
          return prior[0].response;
        }
        // A previously committed answer may always recover its receipt, but
        // an expired grant cannot create a new write.
        if(grant.expiresAt<=Date.now())throw Error("grant expired");
        if(grant.ownerId===undefined || grant.cardEvents===undefined || grant.wordEvents===undefined || grant.resetEvents===undefined)throw Error("grant has no generation");
        await requireScopedSrsGeneration(tx);
        const owners=await tx`SELECT owner_id::text AS owner_id FROM atlas_srs_owners WHERE user_id=${subject}::uuid`;
        if(owners.length!==1 || owners[0].owner_id!==grant.ownerId.toLowerCase())throw Error("SRS owner changed");
        const recovery=await tx`SELECT answer_id::text AS answer_id,active_session_id::text AS active_session_id,active_grant,rating,activity FROM atlas_scoped_answer_recoveries WHERE subject_id=${subject}::uuid AND grant_id=${grant.grantId}::uuid`;
        if(recovery.length && (recovery[0].answer_id!==answerId.toLowerCase() || recovery[0].active_session_id!==sessionId.toLowerCase() || recovery[0].active_grant!==body.grant || recovery[0].rating!==rating || recovery[0].activity!==activity))throw Error("grant superseded");
        const scope={destination:grant.destination,learning:grant.learning,revision:grant.scopeRevision,ui:grant.ui};
        // Locks make scope/release/cue revocation serialize with this write.
        const setting=await tx`SELECT revision FROM user_atlas_scope_settings WHERE user_id=${subject}::uuid FOR SHARE NOWAIT`;
        const releases=await tx`SELECT revision FROM atlas_scoped_queue_releases WHERE revision=${grant.releaseRevision}::uuid AND revoked_at IS NULL FOR SHARE NOWAIT`;
        if(setting.length!==1 || releases.length!==1) throw Error("grant revoked");
        if(!grant.baselineWordSha256) {
          const cues=await tx`SELECT revision FROM atlas_reviewed_practice_cues WHERE revision=${grant.cueRevision}::uuid AND revoked_at IS NULL FOR SHARE NOWAIT`;
          if(cues.length!==1) throw Error("grant revoked");
        }
        const release=await readScopedQueueReleaseInTransaction(tx,subject,scope);
        if(release.revision!==grant.releaseRevision || !(grant.baselineWordSha256 ?
          await baselineAnswerStillAvailable(tx,scope,release,grant) : release.entries.some(e=>e.word.id===grant.wordId))) throw Error("grant revoked");
        const deck=grant.learning==="zh-ja"?"image-ja":"image-en", language=grant.learning==="zh-ja"?"ja":"en";
        const cards=await tx`SELECT id FROM cards WHERE id=${grant.cardId} AND word_id=${grant.wordId} AND deck_key=${deck}`;
        if(cards.length!==1)throw Error("card unavailable");
        const states=await tx`SELECT status,interval_days,review_count,mistake_count FROM user_cards WHERE user_id=${subject}::uuid AND card_id=${grant.cardId} FOR UPDATE NOWAIT`;
        const mastery=await tx`SELECT mastery,last_reviewed_at FROM user_words WHERE user_id=${subject}::uuid AND word_id=${grant.wordId} AND target_language=${language} FOR UPDATE NOWAIT`;
        const state=states[0];
        const next=schedule(state ? {status:state.status as Status,intervalDays:Number(state.interval_days)||0} : {status:"新卡",intervalDays:0},rating,
          state ? {reviewCount:state.review_count,mistakeCount:state.mistake_count} : undefined);
        const result=applyAnswer(Number(mastery[0]?.mastery ?? 0),mastery[0]?.last_reviewed_at ? new Date(mastery[0].last_reviewed_at) : null,rating);
        const mistake=rating==="重來";
        await tx`INSERT INTO user_cards (user_id,card_id,status,interval_days,next_review_at,review_count,mistake_count,last_rating,last_reviewed_at,updated_at)
          VALUES (${subject}::uuid,${grant.cardId},${next.status},${next.intervalDays},${next.nextReviewAt.toISOString()},1,${mistake?1:0},${rating},now(),now())
          ON CONFLICT (user_id,card_id) DO UPDATE SET status=EXCLUDED.status,interval_days=EXCLUDED.interval_days,next_review_at=EXCLUDED.next_review_at,
          review_count=user_cards.review_count+1,mistake_count=user_cards.mistake_count+${mistake?1:0},last_rating=EXCLUDED.last_rating,last_reviewed_at=now(),updated_at=now()`;
        // Check after obtaining the real row write lock. The trigger contributes
        // exactly one event; any concurrent or historical mutation changes the
        // count even if the row was deleted and recreated.
        const cardGeneration=await tx`SELECT count(*)::text AS count FROM atlas_srs_card_events WHERE owner_id=${grant.ownerId}::uuid AND card_id=${grant.cardId}`;
        const resetGeneration=await tx`SELECT count(*)::text AS count FROM atlas_srs_reset_events WHERE owner_id=${grant.ownerId}::uuid`;
        if(BigInt(cardGeneration[0].count)!==BigInt(grant.cardEvents)+1n || String(resetGeneration[0].count)!==grant.resetEvents)throw Error("progress changed");
        await tx`INSERT INTO user_words (user_id,word_id,target_language,mastery,last_reviewed_at,review_count,updated_at)
          VALUES (${subject}::uuid,${grant.wordId},${language},${result.mastery},now(),1,now())
          ON CONFLICT (user_id,word_id,target_language) DO UPDATE SET mastery=EXCLUDED.mastery,last_reviewed_at=now(),review_count=user_words.review_count+1,updated_at=now()`;
        const wordGeneration=await tx`SELECT count(*)::text AS count FROM atlas_srs_word_events WHERE owner_id=${grant.ownerId}::uuid AND word_id=${grant.wordId} AND target_language=${language}`;
        if(BigInt(wordGeneration[0].count)!==BigInt(grant.wordEvents)+1n)throw Error("mastery changed");
        // The production CHECK predates new_recognize. Persist the supported
        // flashcard category and preserve the more specific event in metadata.
        const storedActivity=activity==="new_recognize"?"flashcard":activity as string;
        await tx`INSERT INTO study_logs (user_id,word_id,target_language,activity,rating,is_correct,interval_before,interval_after,mastery_before,mastery_after,metadata)
          VALUES (${subject}::uuid,${grant.wordId},${language},${storedActivity},${ratings.indexOf(rating)},${!mistake},${Number(state?.interval_days ?? 0)},${next.intervalDays},${result.previousDecayed},${result.mastery},${tx.json({cardId:grant.cardId,scoped:true,...(activity==="new_recognize"?{activityDetail:activity}:{})})})`;
        const answer={ok:true,next:{status:next.status,intervalDays:next.intervalDays,nextReviewAt:next.nextReviewAt.toISOString(),humanized:humanizeInterval(next.intervalDays),penaltyApplied:next.appliedPenalty && next.appliedPenalty<1?Math.round((1-next.appliedPenalty)*100):0},mastery:{before:Math.round(result.previousDecayed),after:Math.round(result.mastery),delta:Math.round(result.delta),level:masteryLevel(result.mastery)}};
        await tx`INSERT INTO atlas_scoped_answer_receipts(subject_id,answer_id,grant_id,request_sha256,response)
          VALUES (${subject}::uuid,${answerId}::uuid,${grant.grantId}::uuid,${digest},${tx.json(answer as never)})`;
        return answer;
      });
      return explicitAtlasNoStoreJson(response);
    } catch { return explicitAtlasNoStoreJson({error:"regional answer unavailable"},503); }
  };
}
