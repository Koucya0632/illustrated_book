import {createAtlasCapabilityHandler} from "@/lib/atlas-capability-handler";
import {configuredScopedAtlasReview,scopedAtlasAvailableForSession} from "@/lib/scoped-atlas-availability";
import {getVerifiedScopedSession} from "@/lib/scoped-auth-session";
import {getSql} from "@/lib/db";
export const dynamic="force-dynamic";
export const runtime="nodejs";
export function GET(request: Request) {
  const artifact=configuredScopedAtlasReview();
  let session: Awaited<ReturnType<typeof getVerifiedScopedSession>> = null;
  return createAtlasCapabilityHandler({
    enabled:()=>artifact!==null,
    authenticatedUser:async()=>{
      session=await getVerifiedScopedSession(request);
      return session?.subject ?? null;
    },
    allFourReady:async subject=>{
      const sql=getSql();
      return !!sql && !!session && !!artifact &&
        await scopedAtlasAvailableForSession(sql,subject,session.sessionId,artifact) &&
        configuredScopedAtlasReview()===artifact;
    },
  })();
}
