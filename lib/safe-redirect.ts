// Reject anything that isn't a same-origin path. A `next=` param coming from
// the URL must never be allowed to send the user off-site after login, or
// phishing pages can chain after a real auth flow.
//
// Allowed:   /me   /word/foo   /admin?x=1
// Rejected:  https://evil.com   //evil.com   /\evil.com   /<tab>/evil.com   javascript:...   (empty)
//
// The value is read with the URL parser, as the browser will read it: it drops
// tabs and newlines and treats `\` as `/`, so a prefix check on the raw string
// is not enough. Only the parsed path, query and hash come back out.

const BASE = "https://same-origin.invalid";

export function safeNextPath(next: unknown, fallback = "/"): string {
  if (typeof next !== "string" || !next.startsWith("/")) return fallback;
  let url: URL;
  try {
    url = new URL(next, BASE);
  } catch {
    return fallback;
  }
  if (url.origin !== BASE) return fallback;
  return url.pathname + url.search + url.hash;
}
