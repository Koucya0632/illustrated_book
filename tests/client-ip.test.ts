import assert from "node:assert/strict";
import test from "node:test";
import { clientIpHash } from "../lib/ratelimit";

const SITE = "tuji.nexflow.team";
const RUN_APP = "tuji-web-abc123-an.a.run.app";
const CLOUDFLARE = "172.68.10.20";

/** The headers production receives: each hop appends the address that connected to it. */
function request(host: string, forwardedFor: string, connectingIp?: string): Request {
  const headers = new Headers({ host, "x-forwarded-for": forwardedFor });
  if (connectingIp) headers.set("cf-connecting-ip", connectingIp);
  return new Request(`https://${host}/api/auth/login`, { method: "POST", headers });
}

const visitor = (ip: string, sent = "") =>
  clientIpHash(request(SITE, `${sent ? `${sent}, ` : ""}${ip}, ${CLOUDFLARE}`, ip));

test("an address the client writes into X-Forwarded-For does not change who it is", () => {
  assert.equal(visitor("203.0.113.7", "198.51.100.1"), visitor("203.0.113.7", "198.51.100.2"));
  assert.equal(visitor("203.0.113.7", "198.51.100.1"), visitor("203.0.113.7"));
});

test("two visitors behind Cloudflare are told apart", () => {
  assert.notEqual(visitor("203.0.113.7"), visitor("203.0.113.8"));
});

test("a request that did not come through Cloudflare cannot name its own address", () => {
  const direct = (claimed: string) => clientIpHash(request(RUN_APP, `${claimed}, 203.0.113.7`, claimed));
  assert.equal(direct("198.51.100.1"), direct("198.51.100.2"));
  const skipsCloudflare = (claimed: string) => clientIpHash(request(SITE, `${claimed}, 203.0.113.7`, claimed));
  assert.equal(skipsCloudflare("198.51.100.1"), skipsCloudflare("198.51.100.2"));
});

test("a Cloudflare Worker calling the run.app address cannot name its own address", () => {
  const worker = (claimed: string) => clientIpHash(request(RUN_APP, `${claimed}, ${CLOUDFLARE}`, claimed));
  assert.equal(worker("198.51.100.1"), worker("198.51.100.2"));
});

test("one IPv6 network counts as one visitor", () => {
  assert.equal(visitor("2001:db8:1:2::1"), visitor("2001:db8:1:2:ffff:ffff:ffff:fffe"));
  assert.notEqual(visitor("2001:db8:1:2::1"), visitor("2001:db8:1:3::1"));
});
