/**
 * A write that a browser sent from another origin. A sibling subdomain counts:
 * its requests are same-site, so they carry this site's SameSite=Lax cookies.
 *
 * Sec-Fetch-Site decides when the browser sends it. Otherwise Origin is compared
 * with the Host the browser sent, not with request.url: in proxy.ts on the
 * standalone build that URL is the server's own address (http://0.0.0.0:8080).
 * A request with neither header (a script, a server) is not one: browsers send
 * Origin on every write that is not a plain GET or HEAD.
 */
export function isCrossOriginWrite(request: Request): boolean {
  if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") return false;
  const site = request.headers.get("sec-fetch-site");
  if (site !== null) return site !== "same-origin";
  const origin = request.headers.get("origin");
  if (origin === null) return false;
  try {
    return new URL(origin).host !== request.headers.get("host");
  } catch {
    return true; // "null", from a sandboxed frame or a redirect
  }
}
