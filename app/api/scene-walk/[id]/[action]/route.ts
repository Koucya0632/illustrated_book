import { handleSceneWalkRequest } from "@/lib/scene-walk/server";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// A turn is one model call, retried once when its reply cannot be shown.
export const maxDuration = 90;

const ACTIONS = ["opening", "reply", "express", "stop", "end"] as const;
type Ctx = { params: Promise<{ id: string; action: string }> };

/** opening · reply · express · stop · end — see lib/scene-walk/service.ts. */
export async function POST(request: Request, ctx: Ctx) {
  const { id, action } = await ctx.params;
  const known = ACTIONS.find(a => a === action);
  if (!known) return Response.json({ error: "not_found" }, { status: 404 });
  return handleSceneWalkRequest(request, { action: known, walkId: id });
}
