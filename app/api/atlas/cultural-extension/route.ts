import { getCurrentUserId } from "@/lib/current-user";
import { createCulturalExtensionRoute, readCulturalSnapshot } from "@/lib/explicit-atlas-cultural-route";
import { getSql } from "@/lib/db";
import { scopedAtlasEnabled } from "@/lib/scoped-atlas-availability";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const GET = createCulturalExtensionRoute({
 enabled:scopedAtlasEnabled,
 authenticatedSubject:getCurrentUserId,
 read:async(subject,scope)=>{
  const sql=getSql();if(!sql)throw Error("database unavailable");
  return readCulturalSnapshot(sql,subject,scope);
 },
});
