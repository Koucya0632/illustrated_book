import type { TransactionSql } from "postgres";

/** Lock the parent before session/card locks to serialize account deletion. */
export async function lockScopedSubject(tx:TransactionSql,subject:string):Promise<boolean> {
  const rows=await tx`SELECT id FROM auth.users WHERE id=${subject}::uuid FOR KEY SHARE`;
  return rows.length===1;
}

export async function scopedSessionActive(tx:TransactionSql,subject:string,sessionId:string):Promise<boolean> {
  const rows=await tx`SELECT id FROM auth.sessions WHERE id=${sessionId}::uuid AND user_id=${subject}::uuid AND (not_after IS NULL OR not_after>clock_timestamp())`;
  return rows.length===1;
}
export async function lockScopedSession(tx:TransactionSql,subject:string,sessionId:string):Promise<boolean> {
  const rows=await tx`SELECT id FROM auth.sessions WHERE id=${sessionId}::uuid AND user_id=${subject}::uuid AND (not_after IS NULL OR not_after>clock_timestamp()) FOR SHARE NOWAIT`;
  return rows.length===1;
}
