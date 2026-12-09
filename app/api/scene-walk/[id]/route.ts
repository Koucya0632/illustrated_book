import { handleSceneWalkRequest } from "@/lib/scene-walk/server";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** One walk: its lines, what is still being written, the free assists left and the 回顧. */
export async function GET(request: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  return handleSceneWalkRequest(request, { action: "read", walkId: id });
}

/** Deletes the walk, its messages and anything still being written for it. */
export async function DELETE(request: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  return handleSceneWalkRequest(request, { action: "delete", walkId: id });
}
