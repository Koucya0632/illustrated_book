// ETag + 304 + compression helpers for public GET endpoints.
//
// Most static public routes use `next.config.js`. Catalogue routes pass
// `cacheCatalogue` so only successes and 304s are cacheable; a fixed config
// header would also overwrite no-store on an error response.
//
// Per-user endpoints must NOT use these — use `Cache-Control: private,
// no-store` instead.

import { createHash } from "node:crypto";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import { NextResponse } from "next/server";
import { normalizeUiLang, type LearningDirection, type UiLang } from "./settings";
import { destinationScopeOf, learningDirectionFor, type DestinationId } from "./destinations";

export const CATALOGUE_CLIENT_CACHE = "public, max-age=60";
export const CATALOGUE_EDGE_CACHE = "public, s-maxage=300, stale-while-revalidate=3600";

// Next compresses rendered pages but not Route Handler responses, so the
// catalogue (/api/words is ~585 KB of JSON) left Cloud Run uncompressed and
// Cloudflare only compressed it on the way to the client. Cloud Run bills the
// origin→Cloudflare bytes. Cloudflare asks the origin for gzip/br and decodes
// for clients that can't take them. Brotli quality 5 brings the catalogue to
// about 18% in ~7 ms.
const MIN_ENCODED_BYTES = 1024;
const BROTLI_QUALITY = 5;

type ContentEncoding = "br" | "gzip";

export function negotiateEncoding(acceptEncoding: string | null): ContentEncoding | null {
  if (!acceptEncoding) return null;
  const weights = new Map<string, number>();
  for (const part of acceptEncoding.split(",")) {
    const [name, ...params] = part.split(";").map((piece) => piece.trim());
    if (!name) continue;
    const q = params.find((param) => /^q=/i.test(param));
    const weight = q ? Number(q.slice(2)) : 1;
    weights.set(name.toLowerCase(), Number.isFinite(weight) ? weight : 0);
  }
  const accepts = (name: ContentEncoding) => (weights.get(name) ?? weights.get("*") ?? 0) > 0;
  if (accepts("br")) return "br";
  if (accepts("gzip")) return "gzip";
  return null;
}

// If-None-Match uses weak comparison (RFC 9110 §13.1.2). Cloudflare turns our
// ETag into W/"…" whenever it re-encodes a response, so a client revalidating
// through it never matched the old exact-string check.
export function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const opaque = (tag: string) => tag.trim().replace(/^W\//, "");
  return ifNoneMatch.split(",").some((tag) => tag.trim() === "*" || opaque(tag) === opaque(etag));
}

function encode(body: string, encoding: ContentEncoding): Buffer {
  return encoding === "br"
    ? brotliCompressSync(body, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY } })
    : gzipSync(body);
}

export function publicJson(payload: unknown, req: Request, cacheCatalogue = false, noStore = false): Response {
  const body = JSON.stringify(payload);
  const strongEtag = `"${createHash("sha1").update(body).digest("base64").slice(0, 22)}"`;
  const encodable = Buffer.byteLength(body) >= MIN_ENCODED_BYTES;
  const encoding = encodable ? negotiateEncoding(req.headers.get("accept-encoding")) : null;
  // An encoded body is a different byte sequence, so its tag is weak.
  const etag = encoding ? `W/${strongEtag}` : strongEtag;
  const cacheHeaders: Record<string, string> = noStore ? {
    "Cache-Control": "no-store",
    "Vercel-CDN-Cache-Control": "no-store",
  } : cacheCatalogue ? {
    "Cache-Control": CATALOGUE_CLIENT_CACHE,
    "Vercel-CDN-Cache-Control": CATALOGUE_EDGE_CACHE,
  } : {};
  const vary: Record<string, string> = encodable ? { Vary: "Accept-Encoding" } : {};

  if (etagMatches(req.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers: { ETag: etag, ...vary, ...cacheHeaders } });
  }

  return new NextResponse(encoding ? new Uint8Array(encode(body, encoding)) : body, {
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
