// Response compression for Route Handlers.
//
// Next compresses rendered pages but not Route Handler or metadata route
// responses, so API JSON and the sitemap left Cloud Run uncompressed and
// Cloudflare only compressed them on the way to the client. Cloud Run bills
// the origin→Cloudflare bytes. Cloudflare asks the
// origin for gzip/br and decodes for clients that can't take them. Brotli
// quality 5 brings the catalogue (/api/words, ~585 KB) to about 18% in ~7 ms.

import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import { NextResponse } from "next/server";

const MIN_ENCODED_BYTES = 1024;
const BROTLI_QUALITY = 5;

export type ContentEncoding = "br" | "gzip";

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

/**
 * The encoding a serialized body goes out in. Bodies under 1 KB are never
 * encoded, so they don't vary and carry no Vary header.
 */
export function chooseEncoding(
  body: string,
  req: Request,
): { encoding: ContentEncoding | null; vary: Record<string, string> } {
  if (Buffer.byteLength(body) < MIN_ENCODED_BYTES) return { encoding: null, vary: {} };
  return {
    encoding: negotiateEncoding(req.headers.get("accept-encoding")),
    vary: { Vary: "Accept-Encoding" },
  };
}

export function encodeBody(body: string, encoding: ContentEncoding | null): string | Uint8Array<ArrayBuffer> {
  if (!encoding) return body;
  return new Uint8Array(
    encoding === "br"
      ? brotliCompressSync(body, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY } })
      : gzipSync(body),
  );
}

/** A response for a text body, compressed when the caller accepts it. */
export function compressedResponse(body: string, req: Request, init: ResponseInit = {}): NextResponse {
  const { encoding, vary } = chooseEncoding(body, req);
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(vary)) headers.set(name, value);
  if (encoding) headers.set("Content-Encoding", encoding);
  return new NextResponse(encodeBody(body, encoding), { ...init, headers });
}

/** `NextResponse.json`, compressed when the caller accepts it. */
export function compressedJson(payload: unknown, req: Request, init: ResponseInit = {}): NextResponse {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json");
  return compressedResponse(JSON.stringify(payload), req, { ...init, headers });
}
