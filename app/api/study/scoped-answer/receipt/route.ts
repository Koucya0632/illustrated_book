import { getVerifiedScopedSession } from "@/lib/scoped-auth-session";
import { lockScopedSession } from "@/lib/scoped-session-db";
import { getSql } from "@/lib/db";
import { createScopedStudyAnswerReceiptRoute } from "@/lib/scoped-study-answer-receipt-route";
import { scopedAtlasEnabled } from "@/lib/scoped-atlas-availability";

export const runtime="nodejs";
export const dynamic="force-dynamic";
export const POST=createScopedStudyAnswerReceiptRoute({
  enabled:scopedAtlasEnabled,
  authenticatedSession:getVerifiedScopedSession,
  lockSession:lockScopedSession,
  sql:getSql,
  secret:()=>process.env.ATLAS_SCOPED_ANSWER_SIGNING_KEY ?? "",
});
