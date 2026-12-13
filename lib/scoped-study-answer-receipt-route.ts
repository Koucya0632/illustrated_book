import { createHash } from "node:crypto";
import type { Sql, TransactionSql } from "postgres";
import { explicitAtlasNoStoreJson } from "./explicit-atlas-scope";
import { hasScopedAnswerSigningKey, verifyScopedAnswerGrant } from "./scoped-answer-token";
import { lockScopedSubject } from "./scoped-session-db";

/** Recover an already committed receipt; this endpoint never writes an answer. */
export function createScopedStudyAnswerReceiptRoute(deps: {
  enabled:()=>boolean; authenticatedSession:(req:Request)=>Promise<{subject:string;sessionId:string}|null>;
  sql:()=>Sql|null; secret:()=>string; lockSession:(tx:TransactionSql,subject:string,sessionId:string)=>Promise<boolean>;
}) {
  return async (req:Request):Promise<Response> => {
    try {
      if(!deps.enabled())return explicitAtlasNoStoreJson({error:"regional answer unavailable"},503);
      const session=await deps.authenticatedSession(req);
      if(!session)return explicitAtlasNoStoreJson({error:"unauthorized"},401);
      const body=await req.json().catch(()=>null) as {grant?:unknown;answerId?:unknown;rating?:unknown;activity?:unknown}|null;
      const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if(!body || Object.keys(body).some(k=>!["grant","answerId","rating","activity"].includes(k)) ||
         typeof body.answerId!=="string" || !uuid.test(body.answerId) || typeof body.rating!=="string" ||
         !["重來","困難","穩定","熟練"].includes(body.rating) ||
         (body.activity!==undefined && body.activity!=="mcq" && body.activity!=="new_recognize"))return explicitAtlasNoStoreJson({error:"invalid answer"},400);
      const secret=deps.secret();if(!hasScopedAnswerSigningKey(secret))throw Error("unavailable");
      let grant;
      try { grant=verifyScopedAnswerGrant(body.grant,secret,Date.now(),true); } catch {return explicitAtlasNoStoreJson({error:"invalid grant"},403);}
      if(grant.subject!==session.subject)return explicitAtlasNoStoreJson({error:"invalid grant"},403);
      const sql=deps.sql();if(!sql || req.signal.aborted)throw Error("unavailable");
      const digest=createHash("sha256").update(JSON.stringify({grant:body.grant,answerId:body.answerId,rating:body.rating,activity:body.activity ?? "mcq"})).digest("hex");
      const receipt=await sql.begin(async tx=>{
        if(!await lockScopedSubject(tx,session.subject))throw Error("account unavailable");
        if(!await deps.lockSession(tx,session.subject,session.sessionId))throw Error("session unavailable");
        const rows=await tx`SELECT response,request_sha256,grant_id::text AS grant_id FROM atlas_scoped_answer_receipts WHERE subject_id=${session.subject}::uuid AND answer_id=${body.answerId as string}::uuid`;
        if(rows.length!==1 || rows[0].grant_id!==grant.grantId.toLowerCase())return null;
        if(rows[0].request_sha256===digest)return rows[0].response;
        const rotations=await tx`SELECT 1 FROM atlas_scoped_answer_recoveries WHERE subject_id=${session.subject}::uuid AND grant_id=${grant.grantId}::uuid AND answer_id=${body.answerId as string}::uuid AND original_request_sha256=${digest}`;
        return rotations.length===1 ? rows[0].response : null;
      });
      if(receipt===null)return explicitAtlasNoStoreJson({error:"receipt unavailable"},404);
      return explicitAtlasNoStoreJson(receipt);
    } catch { return explicitAtlasNoStoreJson({error:"regional answer unavailable"},503); }
  };
}
