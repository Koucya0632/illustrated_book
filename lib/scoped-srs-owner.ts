import type { Sql, TransactionSql } from "postgres";
import {lockScopedSubject} from "./scoped-session-db";
import {requireScopedSrsGeneration} from "./scoped-srs-generation";

/** Candidate only. Bootstrap never waits while holding earlier SRS locks:
 * on contention the transaction rolls back and retries a bounded number of
 * times. The auth parent blocks new FK-backed rows during the baseline scan. */
export async function ensureScopedSrsOwner(sql:Sql,subject:string,continueWork:()=>boolean,verifySession?:(tx:TransactionSql)=>Promise<boolean>):Promise<string> {
  if(!continueWork())throw Error("scope unavailable");
  const existing=await sql`SELECT owner_id::text AS owner_id FROM atlas_srs_owners WHERE user_id=${subject}::uuid`;
  // The caller rechecks the owner in its own snapshot before issuing a grant.
  if(existing.length===1)return String(existing[0].owner_id);
  for(let attempt=0;attempt<3;attempt++) {
    if(!continueWork())throw Error("scope unavailable");
    try {
      return await sql.begin(async tx=>{
        await tx`SET LOCAL lock_timeout='100ms'`;
        await requireScopedSrsGeneration(tx);
        const parent=await tx`SELECT id FROM auth.users WHERE id=${subject}::uuid FOR UPDATE NOWAIT`;
        if(parent.length!==1)throw Error("account unavailable");
        if(verifySession && !await verifySession(tx))throw Error("session unavailable");
        const existing=await tx`SELECT owner_id::text AS owner_id FROM atlas_srs_owners WHERE user_id=${subject}::uuid`;
        if(existing.length===1)return String(existing[0].owner_id);
        const sizes=await tx`SELECT (SELECT count(*) FROM user_cards WHERE user_id=${subject}::uuid)::int AS cards,
          (SELECT count(*) FROM user_words WHERE user_id=${subject}::uuid)::int AS words`;
        if(Number(sizes[0].cards)>10000 || Number(sizes[0].words)>10000)throw Error("bootstrap exceeds limit");
        await tx`SELECT 1 FROM user_cards WHERE user_id=${subject}::uuid ORDER BY card_id FOR UPDATE NOWAIT`;
        await tx`SELECT 1 FROM user_words WHERE user_id=${subject}::uuid ORDER BY word_id,target_language FOR UPDATE NOWAIT`;
        const created=await tx`INSERT INTO atlas_srs_owners(user_id) VALUES (${subject}::uuid) RETURNING owner_id::text AS owner_id`;
        return String(created[0].owner_id);
      });
    } catch(error) {
      const code=(error as {code?:string})?.code;
      if(!["55P03","40P01","40001"].includes(code ?? "") || attempt===2)throw error;
      await new Promise(resolve=>setTimeout(resolve,25*(attempt+1)));
    }
  }
  throw Error("scope unavailable");
}

/** Serialize resets with bootstrap and scoped answers. Even before migration,
 * the parent lock is needed to prevent a clear racing initial activation. */
export async function recordScopedOwnerResetIfAvailable(tx:TransactionSql,subject:string):Promise<void> {
  // Also serialize clears that start before installation with the first bootstrap.
  if(!await lockScopedSubject(tx,subject))throw Error("account unavailable");
  const [state]=await tx`SELECT to_regclass('atlas_srs_owners') IS NOT NULL AS present`;
  if(!state.present)return;
  const owners=await tx`SELECT owner_id::text AS owner_id FROM atlas_srs_owners WHERE user_id=${subject}::uuid`;
  if(!owners.length)return;
  if(owners.length!==1)throw Error("SRS owner unavailable");
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${subject},642128))`;
  await tx`INSERT INTO atlas_srs_reset_events(owner_id) VALUES (${owners[0].owner_id}::uuid)`;
}
