import "server-only";
import { createClient, createServiceRoleClient } from "./supabase/server";

/** The session id is read only from the exact bearer verified by Supabase. */
export async function getVerifiedScopedSession(req: Request): Promise<{subject:string;sessionId:string}|null> {
  const header=req.headers.get("authorization");
  let token: string | undefined;
  if(header !== null) {
    const match=/^Bearer\s+(\S+)$/i.exec(header);
    if(!match)return null;
    token=match[1];
  } else {
    const client=await createClient();
    token=(await client.auth.getSession()).data.session?.access_token;
  }
  if(!token || token.length>16384)return null;
  const result=await createServiceRoleClient({timeoutMs:5000}).auth.getUser(token);
  if(result.error || !result.data.user)return null;
  const pieces=token.split("."); if(pieces.length!==3)return null;
  let payload: {sub?:unknown;session_id?:unknown};
  try { payload=JSON.parse(Buffer.from(pieces[1],"base64url").toString("utf8")); } catch { return null; }
  const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if(typeof payload.session_id!=="string" || !uuid.test(payload.session_id) || payload.sub!==result.data.user.id)return null;
  return {subject:result.data.user.id,sessionId:payload.session_id};
}
