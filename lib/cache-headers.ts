// ETag + 304 helpers for public GET endpoints (compression: lib/http/compress.ts).
//
// Most static public routes use `next.config.js`. Catalogue routes pass
// `cacheCatalogue` so only successes and 304s are cacheable; a fixed config
// header would also overwrite no-store on an error response.
//
// Per-user endpoints must NOT use these — use `Cache-Control: private,
// no-store` instead.

import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { normalizeUiLang, type LearningDirection, type UiLang } from "./settings";
import { destinationScopeOf, learningDirectionFor, type DestinationId } from "./destinations";
import { chooseEncoding, encodeBody } from "./http/compress";

export const CATALOGUE_CLIENT_CACHE = "public, max-age=60";
export const CATALOGUE_EDGE_CACHE = "public, s-maxage=300, stale-while-revalidate=3600";

// If-None-Match uses weak comparison (RFC 9110 §13.1.2). Cloudflare turns our
// ETag into W/"…" whenever it re-encodes a response, so a client revalidating
// through it never matched the old exact-string check.
export function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const opaque = (tag: string) => tag.trim().replace(/^W\//, "");
  return ifNoneMatch.split(",").some((tag) => tag.trim() === "*" || opaque(tag) === opaque(etag));
}

export function publicJson(payload: unknown, req: Request, cacheCatalogue = false, noStore = false): Response {
  const body = JSON.stringify(payload);
  const strongEtag = `"${createHash("sha1").update(body).digest("base64").slice(0, 22)}"`;
  const { encoding, vary } = chooseEncoding(body, req);
  // An encoded body is a different byte sequence, so its tag is weak.
  const etag = encoding ? `W/${strongEtag}` : strongEtag;
  const cacheHeaders: Record<string, string> = noStore ? {
    "Cache-Control": "no-store",
    "Vercel-CDN-Cache-Control": "no-store",
  } : cacheCatalogue ? {
    "Cache-Control": CATALOGUE_CLIENT_CACHE,
    "Vercel-CDN-Cache-Control": CATALOGUE_EDGE_CACHE,
  } : {};

  if (etagMatches(req.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers: { ETag: etag, ...vary, ...cacheHeaders } });
  }

  return new NextResponse(encodeBody(body, encoding), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      ETag: etag,
      ...(encoding ? { "Content-Encoding": encoding } : {}),
      ...vary,
      ...cacheHeaders,
    },
  });
}

export function readLang(req: Request, fallback: UiLang = "zh-Hant"): UiLang {
  const raw = new URL(req.url).searchParams.get("lang");
  return raw == null ? fallback : normalizeUiLang(raw);
}

/** The 地區 a request states, or undefined (`destinationScopeOf`). */
export function readDestinationScope(req: Request): DestinationId | undefined {
  return destinationScopeOf(new URL(req.url).searchParams);
}

/** The language a request is scoped to, whichever of `?destination=` and `?learning=` it states. */
export function readLearningDirection(
  req: Request,
  fallback: LearningDirection = "zh-en",
): LearningDirection {
  const destination = readDestinationScope(req);
  return destination ? learningDirectionFor(destination) : fallback;
}

/**
 * Whether the request states its own language scope, so no fallback to the
 * caller's stored settings is needed.
 *
 * Presence, not validity: a bad `learning=klingon` still says the caller
 * intended to scope itself, and `readLearningDirection` clamps it. The
 * distinction decides two things at once — whether the route pays for a user
 * lookup, and whether the URL is a complete cache key. Anything reading this
 * for the second reason must agree with the response's caching decision.
 */
export function hasExplicitLanguageScope(req: Request): boolean {
  const params = new URL(req.url).searchParams;
  return params.has("lang") && (params.has("learning") || params.has("destination"));
}
