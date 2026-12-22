import { BlockList, isIP, isIPv4 } from "node:net";

// Cloudflare's published ranges (https://www.cloudflare.com/ips/, copied 2026-12-22).
// A range missing here makes everyone behind it share one address, so check the list
// if visitors start getting 429 for no reason.
const CLOUDFLARE = new BlockList();
for (const range of [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
  "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
  "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32",
  "2a06:98c0::/29", "2c0f:f248::/32",
]) {
  const [network, prefix] = range.split("/");
  CLOUDFLARE.addSubnet(network, Number(prefix), family(network));
}

/**
 * The address to count a request against, one the client cannot choose.
 *
 * Production is client → Cloudflare → Cloud Run. Each hop appends the address that
 * connected to it to X-Forwarded-For, so only the last entry, Cloud Run's, is certain.
 * When that is Cloudflare, CF-Connecting-IP names the visitor. Cloud Run also answers
 * without Cloudflare, where a client writes that header itself: directly, or from a
 * Cloudflare Worker, which can only do it on the run.app host. Those count as the last entry.
 */
export function clientIp(req: Request): string {
  const last = req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "";
  if (!isIP(last)) return "unknown";
  const visitor = req.headers.get("cf-connecting-ip") ?? "";
  const viaSite = CLOUDFLARE.check(last, family(last)) && !/\.run\.app(:\d+)?$/i.test(req.headers.get("host") ?? "");
  return network(viaSite && isIP(visitor) ? visitor : last);
}

function family(ip: string): "ipv4" | "ipv6" {
  return isIPv4(ip) ? "ipv4" : "ipv6";
}

/** An IPv6 customer holds at least a /64, so its first four groups are the visitor. */
function network(ip: string): string {
  if (isIPv4(ip)) return ip;
  const [head, tail] = new URL(`http://[${ip.split("%")[0]}]`).hostname.slice(1, -1).split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const after = tail ? tail.split(":").length : 0;
    while (groups.length < 8 - after) groups.push("0");
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}
