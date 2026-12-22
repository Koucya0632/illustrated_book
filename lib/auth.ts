// Tiny single-password auth.
//
// On login we set an httpOnly cookie containing `<expiry>.<hmac>`, where the
// HMAC is over `<expiry>` using ADMIN_PASSWORD as the key. We never store the
// password itself in the cookie. Middleware re-verifies the HMAC on every
// admin request.
//
// Uses Web Crypto so it runs in Edge runtime (middleware) and Node alike.

const ENCODER = new TextEncoder();

export const ADMIN_COOKIE = "eepd_admin";
const ADMIN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/** Marks a browser that has signed in as admin before. It grants nothing but its own login limit. */
export const ADMIN_DEVICE_COOKIE = "eepd_admin_device";
const ADMIN_DEVICE_TTL_MS = 180 * 24 * 60 * 60 * 1000;

// HMAC signing key for the admin cookie. Prefer ADMIN_SECRET so rotating the
// admin password doesn't invalidate every signed cookie, and a leaked HMAC key
// doesn't hand over the login password. Fall back to ADMIN_PASSWORD so
// existing deployments keep working until they set ADMIN_SECRET.
function signingKey(): string | null {
  return process.env.ADMIN_SECRET || process.env.ADMIN_PASSWORD || null;
}

// Constant-time string compare. Returns false fast on length mismatch (which
// is itself observable, but acceptable for our threat model).
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function hmac(key: string, data: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    ENCODER.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, ENCODER.encode(data));
  // base64url
  const b = String.fromCharCode(...new Uint8Array(sig));
  return btoa(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// `<expiry>.<hmac>`. The purpose is signed too, so one kind of token never passes as the other.
async function mintToken(purpose: string, ttlMs: number): Promise<string> {
  const key = signingKey();
  if (!key) throw new Error("ADMIN_SECRET (or ADMIN_PASSWORD) not set");
  const expiry = String(Date.now() + ttlMs);
  const sig = await hmac(key, purpose + expiry);
  return `${expiry}.${sig}`;
}

async function verifyToken(purpose: string, token: string | undefined): Promise<boolean> {
  if (!token) return false;
  const key = signingKey();
  if (!key) return false;
  const [expiry, sig] = token.split(".");
  if (!expiry || !sig) return false;
  // Digits only: anything else is NaN, which no expiry check catches, and could smuggle in a purpose.
  if (!/^\d+$/.test(expiry) || Number(expiry) < Date.now()) return false;
  const expected = await hmac(key, purpose + expiry);
  return timingSafeEqual(expected, sig);
}

// The session signs a bare expiry, which keeps the cookies already issued valid.
export const mintAdminToken = () => mintToken("", ADMIN_TTL_MS);
export const verifyAdminToken = (token: string | undefined) => verifyToken("", token);
export const mintAdminDeviceToken = () => mintToken("device:", ADMIN_DEVICE_TTL_MS);
export const verifyAdminDeviceToken = (token: string | undefined) => verifyToken("device:", token);

export function cookieMaxAgeSeconds(): number {
  return Math.floor(ADMIN_TTL_MS / 1000);
}

export function deviceCookieMaxAgeSeconds(): number {
  return Math.floor(ADMIN_DEVICE_TTL_MS / 1000);
}
