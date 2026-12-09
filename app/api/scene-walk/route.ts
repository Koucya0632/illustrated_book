import { handleSceneWalkRequest } from "@/lib/scene-walk/server";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Starting a walk writes its opening, one model call of a few seconds.
export const maxDuration = 60;
/** The person's walks on every scene, newest first (`?uiLanguage=`), with the price and the balance. */
export function GET(request: Request) { return handleSceneWalkRequest(request, { action: "list" }); }
/** Starts or resumes a walk on one scene, with its opening. */
export function POST(request: Request) { return handleSceneWalkRequest(request, { action: "start" }); }
