import { createHash } from "node:crypto";
import type { Sql, TransactionSql } from "postgres";
import { explicitAtlasNoStoreJson } from "./explicit-atlas-scope";
import { hasScopedAnswerSigningKey, signScopedAnswerGrant, verifyScopedAnswerGrant } from "./scoped-answer-token";
import { readScopedQueueReleaseInTransaction } from "./scoped-queue-release";
import { requireScopedSrsGeneration } from "./scoped-srs-generation";
import { lockScopedEntitlements } from "./scoped-entitlement-lock";
import { baselineAnswerStillAvailable } from "./scoped-study-baseline";

/** Rebind one uncommitted answer to a current session, preserving its single-use grant ID and expiry. */
export function createScopedStudyAnswerRecoveryRoute(deps:{enabled:()=>boolean;authenticatedSession:(req:Request)=>Promise<{subject:string;sessionId:string}|null>;sql:()=>Sql|null;secret:()=>string;lockSession:(tx:TransactionSql,subject:string,sessionId:string)=>Promise<boolean>;now?:()=>number}) {
  return async (req:Request):Promise<Response>=>{
    try {
      if(!deps.enabled())return explicitAtlasNoStoreJson({error:"regional answer unavailable"},503);
      const session=await deps.authenticatedSession(req);if(!session)return explicitAtlasNoStoreJson({error:"unauthorized"},401);
      const body=await req.json().catch(()=>null) as {grant?:unknown;answerId?:unknown;rating?:unknown;activity?:unknown}|null;
      const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if(!body || Object.keys(body).some(k=>!["grant","answerId","rating","activity"].includes(k)) || typeof body.grant!=="string" ||
         typeof body.answerId!=="string" || !uuid.test(body.answerId) || typeof body.rating!=="string" || !["重來","困難","穩定","熟練"].includes(body.rating) ||
         (body.activity!==undefined && body.activity!=="mcq" && body.activity!=="new_recognize"))return explicitAtlasNoStoreJson({error:"invalid answer"},400);
      const secret=deps.secret();if(!hasScopedAnswerSigningKey(secret))throw Error("unavailable");
      // Expired grants are historical evidence only; current authorization and
      // the signed SRS generations are checked before any new grant is issued.
      const now=()=>deps.now?.() ?? Date.now();
      let grant;try{grant=verifyScopedAnswerGrant(body.grant,secret,now(),true);}catch{return explicitAtlasNoStoreJson({error:"invalid grant"},403);}
      if(grant.subject!==session.subject)return explicitAtlasNoStoreJson({error:"invalid grant"},403);
      const sql=deps.sql();if(!sql || req.signal.aborted)throw Error("unavailable");
      const answerId=body.answerId, original=body.grant;
      const hash=(v:string)=>createHash("sha256").update(v).digest("hex");
      const grantHash=hash(original), requestHash=hash(JSON.stringify({grant:original,answerId,rating:body.rating,activity:body.activity ?? "mcq"}));
      const result=await sql.begin(async tx=>{
        await tx`SET TRANSACTION ISOLATION LEVEL READ COMMITTED`;
        await lockScopedEntitlements(tx,session.subject);
        if(!(await tx`SELECT pg_try_advisory_xact_lock(hashtextextended(${session.subject},642128)) AS locked`)[0].locked)throw Error("subject busy");
        if(!await deps.lockSession(tx,session.subject,session.sessionId))throw Error("session unavailable");
        if(!(await tx`SELECT pg_try_advisory_xact_lock(hashtextextended(${'atlas-answer:'+session.subject+':'+grant.grantId},642129)) AS locked`)[0].locked)throw Error("grant busy");
        const prior=await tx`SELECT answer_id::text AS answer_id,original_grant_sha256,original_request_sha256,active_session_id::text AS active_session_id,active_grant FROM atlas_scoped_answer_recoveries WHERE subject_id=${session.subject}::uuid AND grant_id=${grant.grantId}::uuid`;
        if(prior.length && (prior[0].answer_id!==answerId.toLowerCase() || prior[0].original_grant_sha256!==grantHash || prior[0].original_request_sha256!==requestHash))throw Error("recovery conflict");
        const receipts=await tx`SELECT answer_id::text AS answer_id,grant_id::text AS grant_id,request_sha256,response FROM atlas_scoped_answer_receipts WHERE subject_id=${session.subject}::uuid AND (answer_id=${answerId}::uuid OR grant_id=${grant.grantId}::uuid)`;
        if(receipts.length){
          if(receipts.length!==1 || receipts[0].answer_id!==answerId.toLowerCase() || receipts[0].grant_id!==grant.grantId.toLowerCase() || (!prior.length && receipts[0].request_sha256!==requestHash))throw Error("receipt conflict");
          return {kind:"receipt",response:receipts[0].response};
        }
        if(grant.ownerId===undefined || grant.cardEvents===undefined || grant.wordEvents===undefined || grant.resetEvents===undefined)return {kind:"needs_review",reason:"generation_unavailable"};
        await requireScopedSrsGeneration(tx);
        const owners=await tx`SELECT owner_id::text AS owner_id FROM atlas_srs_owners WHERE user_id=${session.subject}::uuid`;
        if(owners.length!==1 || owners[0].owner_id!==grant.ownerId.toLowerCase())return {kind:"needs_review",reason:"generation_unavailable"};
        const setting=await tx`SELECT revision::text AS revision,destination,learning_direction FROM user_atlas_scope_settings WHERE user_id=${session.subject}::uuid FOR SHARE NOWAIT`;
        const releases=await tx`SELECT revision FROM atlas_scoped_queue_releases WHERE revision=${grant.releaseRevision}::uuid AND revoked_at IS NULL FOR SHARE NOWAIT`;
        if(setting.length!==1 || setting[0].revision!==grant.scopeRevision || setting[0].destination!==grant.destination || setting[0].learning_direction!==grant.learning || releases.length!==1)
          return {kind:"needs_review",reason:"authorization_changed"};
        if(!grant.baselineWordSha256) {
          const cues=await tx`SELECT revision FROM atlas_reviewed_practice_cues WHERE revision=${grant.cueRevision}::uuid AND revoked_at IS NULL FOR SHARE NOWAIT`;
          if(cues.length!==1) return {kind:"needs_review",reason:"authorization_changed"};
        }
        const scope={destination:grant.destination,learning:grant.learning,revision:grant.scopeRevision,ui:grant.ui};
        const release=await readScopedQueueReleaseInTransaction(tx,session.subject,scope);
        if(release.revision!==grant.releaseRevision || !(grant.baselineWordSha256 ?
          await baselineAnswerStillAvailable(tx,scope,release,grant) : release.entries.some(e=>e.word.id===grant.wordId)))
          return {kind:"needs_review",reason:"authorization_changed"};
        const deck=grant.learning==="zh-ja"?"image-ja":"image-en";
        const cards=await tx`SELECT id FROM cards WHERE id=${grant.cardId} AND word_id=${grant.wordId} AND deck_key=${deck}`;
        if(cards.length!==1)return {kind:"needs_review",reason:"content_changed"};
        const cardGeneration=await tx`SELECT count(*)::text AS count FROM atlas_srs_card_events WHERE owner_id=${grant.ownerId}::uuid AND card_id=${grant.cardId}`;
        const language=grant.learning==="zh-ja"?"ja":"en";
        const wordGeneration=await tx`SELECT count(*)::text AS count FROM atlas_srs_word_events WHERE owner_id=${grant.ownerId}::uuid AND word_id=${grant.wordId} AND target_language=${language}`;
        const resetGeneration=await tx`SELECT count(*)::text AS count FROM atlas_srs_reset_events WHERE owner_id=${grant.ownerId}::uuid`;
        if(String(cardGeneration[0].count)!==grant.cardEvents || String(wordGeneration[0].count)!==grant.wordEvents || String(resetGeneration[0].count)!==grant.resetEvents)return {kind:"needs_review",reason:"progress_changed"};
        if(prior.length && prior[0].active_session_id===session.sessionId.toLowerCase()){
          try { verifyScopedAnswerGrant(prior[0].active_grant,secret,now());return {kind:"grant",grant:prior[0].active_grant}; } catch { /* issue a freshly revalidated short grant */ }
        }
        const next=signScopedAnswerGrant({...grant,sessionId:session.sessionId,expiresAt:now()+15*60*1000},secret);
        await tx`INSERT INTO atlas_scoped_answer_recoveries(subject_id,grant_id,answer_id,original_grant_sha256,original_request_sha256,rating,activity,active_session_id,active_grant)
          VALUES (${session.subject}::uuid,${grant.grantId}::uuid,${answerId}::uuid,${grantHash},${requestHash},${body.rating as string},${(body.activity ?? "mcq") as string},${session.sessionId}::uuid,${next})
          ON CONFLICT(subject_id,grant_id) DO UPDATE SET active_session_id=EXCLUDED.active_session_id,active_grant=EXCLUDED.active_grant`;
        return {kind:"grant",grant:next};
      });
      return explicitAtlasNoStoreJson(result,result.kind==="needs_review"?409:200);
    }catch{return explicitAtlasNoStoreJson({error:"regional answer unavailable"},503);}
  };
}
