// The proxy validates the caller (session cookie or Bearer token) and passes
// the user id to route handlers in the `x-user-id` request header, with an
// HMAC proof in `x-user-id-proof`. Route handlers accept the id only when the
// proof matches. A request that the proxy matcher skips reaches the app with
// the client's own headers, so a bare `x-user-id` must never count as identity.
//
// The HMAC key is derived from SUPABASE_SERVICE_ROLE_KEY, which the proxy
// already needs for the Bearer path. Without it nothing is stamped and every
// caller falls back to the session lookup.
//
// Web Crypto, so this runs in the proxy and in Node route handlers alike.

export const USER_ID_HEADER = "x-user-id";
export const USER_ID_PROOF_HEADER = "x-user-id-proof";

const ENCODER = new TextEncoder();

function defaultSecret(): string | undefined {
  return process.env.SUPABASE_SERVICE_ROLE_KEY || undefined;
}

async function key(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", ENCODER.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}

function message(userId: string): Uint8Array<ArrayBuffer> {
  return ENCODER.encode(`tuji:x-user-id:v1:${userId}`);
}

function toBase64Url(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/** Remove any id and proof that the client sent. */
export function clearUserId(headers: Headers): void {
  headers.delete(USER_ID_HEADER);
  headers.delete(USER_ID_PROOF_HEADER);
}

/** Set the validated user id and its proof. Without a key, set neither. */
export async function stampUserId(
  headers: Headers,
  userId: string,
  secret: string | undefined = defaultSecret(),
): Promise<void> {
  clearUserId(headers);
  if (!secret) return;
  const proof = await crypto.subtle.sign("HMAC", await key(secret, "sign"), message(userId));
  headers.set(USER_ID_HEADER, userId);
  headers.set(USER_ID_PROOF_HEADER, toBase64Url(proof));
}

/**
 * The user id that the proxy stamped, or else whatever the session lookup
 * returns. A header without a matching proof is ignored.
 */
export async function resolveUserId(
  headers: Headers,
  sessionLookup: () => Promise<string | null>,
  secret: string | undefined = defaultSecret(),
): Promise<string | null> {
  const userId = headers.get(USER_ID_HEADER);
  const proof = fromBase64Url(headers.get(USER_ID_PROOF_HEADER) ?? "");
  if (userId && proof && secret) {
    const valid = await crypto.subtle.verify("HMAC", await key(secret, "verify"), proof, message(userId));
    if (valid) return userId;
  }
  return sessionLookup();
}
