// The same catalogue with drafts over what is published, for the accounts in
// SCENE_DRAFT_USER_IDS. Only Debug builds of the apps ask for it.

import { scenesHandlers } from "@/lib/scenes/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return await scenesHandlers.draft(req);
}
