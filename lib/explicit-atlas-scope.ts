// Experimental request contract; explicit requests are blocked until the
// independently scoped data path and reviewed content are available.
// Destination and learning are independent; absent destination delegates to
// the existing legacy route without interpreting its parameters.
import { isDestinationId, type DestinationId } from "./destinations";
import type { LearningDirection, UiLang } from "./settings";

export type ExplicitAtlasScope =
  | { kind: "legacy" }
  | { kind: "invalid"; reason: "invalid-capability" | "ambiguous-parameter" | "invalid-destination" | "invalid-learning" | "invalid-lang" }
  | { kind: "explicit"; destination: DestinationId; learning: LearningDirection; lang: UiLang | undefined };

/** This proposed wire capability is not yet supported by shipped clients. */
export function parseExplicitAtlasScope(req: Request): ExplicitAtlasScope {
  const params = new URL(req.url).searchParams;
  const capability = params.getAll("regionalProjection");
  if (capability.length === 0) return { kind: "legacy" };
  if (capability.length !== 1 || capability[0] !== "1") return { kind: "invalid", reason: "invalid-capability" };
  if (!params.has("destination")) return { kind: "legacy" };
  for (const key of ["destination", "learning", "lang", "textPractice"]) {
    if (params.getAll(key).length > 1) return { kind: "invalid", reason: "ambiguous-parameter" };
  }
  const destination = params.get("destination");
  if (!isDestinationId(destination)) return { kind: "invalid", reason: "invalid-destination" };
  const learning = params.get("learning");
  if (learning !== "zh-en" && learning !== "zh-ja") return { kind: "invalid", reason: "invalid-learning" };
  const lang = params.get("lang");
  if (lang !== null && lang !== "zh-Hant" && lang !== "zh-Hans" && lang !== "ja" && lang !== "en") {
    return { kind: "invalid", reason: "invalid-lang" };
  }
  return { kind: "explicit", destination, learning, lang: lang ?? undefined };
}

/** New explicit-scope responses must not use either browser or shared caches. */
export function explicitAtlasNoStoreJson(payload: unknown, status = 200): Response {
  return Response.json(payload, {
    status,
    headers: { "Cache-Control": "no-store", "Vercel-CDN-Cache-Control": "no-store" },
  });
}

/** Block new scoped reads until independent region projection exists. */
export function blockUnavailableExplicitAtlas(req: Request): Response | undefined {
  const scope = parseExplicitAtlasScope(req);
  if (scope.kind === "legacy") return undefined;
  if (scope.kind === "invalid") return explicitAtlasNoStoreJson({ error: "invalid regional request" }, 400);
  return explicitAtlasNoStoreJson({ error: "regional projection unavailable" }, 503);
}
