// The admin gate in proxy.ts: a logged-in admin's browser carries the admin
// cookie on any same-site request, a sibling subdomain's included, so a write
// must also come from this origin. And the gate runs on every admin path.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import test from "node:test";

// next/server reads it from globalThis, as the Next.js runtime provides it.
(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = AsyncLocalStorage;
process.env.ADMIN_SECRET = "admin-same-origin-test-secret";

// Loaded after the line above, which static imports would run before.
const loaded = (async () => ({
  ...await import("next/server"),
  ...await import("next/experimental/testing/server"),
  ...await import("../lib/auth"),
  ...await import("../proxy"),
}))();

const SITE = "https://tuji.example";
const REPORT = `${SITE}/api/admin/atlas/reports/9b2f8c1e-4d1a-4c2b-9f3e-2a6b7c8d9e0f`;
// What proxy.ts sees on the standalone build: the server's own address, the site in Host.
const INTERNAL = "http://localhost:8080/api/admin/atlas/reports/9b2f8c1e-4d1a-4c2b-9f3e-2a6b7c8d9e0f";

async function call(url: string, init: { method?: string; headers?: Record<string, string>; admin?: boolean } = {}) {
  const { NextRequest, ADMIN_COOKIE, mintAdminToken, proxy } = await loaded;
  const headers = new Headers({ host: "tuji.example", ...init.headers });
  if (init.admin !== false) headers.set("cookie", `${ADMIN_COOKIE}=${await mintAdminToken()}`);
  const method = init.method ?? "POST";
  const body = method === "GET" || method === "HEAD" ? undefined : JSON.stringify({ action: "takedown" });
  return proxy(new NextRequest(url, { method, headers, body }));
}

const passed = (response: Response) => response.headers.get("x-middleware-next") === "1";

test("an admin write from a sibling subdomain is refused", async () => {
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const response = await call(REPORT, {
      method, headers: { origin: "https://other.tuji.example", "sec-fetch-site": "same-site" },
    });
    assert.equal(response.status, 403, method);
    assert.equal(passed(response), false, method);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
  }
});

test("an admin write is refused when either header says it came from elsewhere", async () => {
  const elsewhere: Record<string, string>[] = [
    { "sec-fetch-site": "same-site" },
    { "sec-fetch-site": "cross-site" },
    { origin: "https://evil.example" },
    { origin: "null" },
    { origin: SITE, "sec-fetch-site": "same-site" },
    { origin: SITE, "sec-fetch-site": "none" },
  ];
  for (const headers of elsewhere) {
    assert.equal((await call(REPORT, { headers })).status, 403, JSON.stringify(headers));
  }
  // Admin pages take no writes from elsewhere either.
  assert.equal((await call(`${SITE}/admin/words`, { headers: { origin: "https://evil.example" } })).status, 403);
});

test("the admin's own writes, and clients that send neither header, go through", async () => {
  assert.ok(passed(await call(REPORT, { headers: { origin: SITE, "sec-fetch-site": "same-origin" } })));
  assert.ok(passed(await call(REPORT, { headers: { origin: SITE } })));
  assert.ok(passed(await call(REPORT)));
  // On the deployed server the URL proxy.ts sees is not the site's.
  assert.ok(passed(await call(INTERNAL, { headers: { origin: SITE, "sec-fetch-site": "same-origin" } })));
  assert.ok(passed(await call(INTERNAL, { headers: { origin: SITE } })));
  assert.equal((await call(INTERNAL, { headers: { origin: "https://other.tuji.example" } })).status, 403);
});

test("reads are not refused for where they came from", async () => {
  const response = await call(`${SITE}/api/admin/words`, {
    method: "GET", headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
  });
  assert.ok(passed(response));
});

test("without the admin cookie a write is still unauthorized", async () => {
  const response = await call(REPORT, { admin: false, headers: { origin: SITE, "sec-fetch-site": "same-origin" } });
  assert.equal(response.status, 401);
});

test("the gate runs on every admin path, one that ends like an image included", async () => {
  const { unstable_doesMiddlewareMatch, config } = await loaded;
  for (const url of ["/admin", "/admin/words", "/admin/words/x.png", "/api/admin/words", "/api/admin/words/x.png", "/api/admin/atlas/items/x.webp"]) {
    assert.equal(unstable_doesMiddlewareMatch({ config, url }), true, url);
  }
  // Static files elsewhere still skip it.
  assert.equal(unstable_doesMiddlewareMatch({ config, url: "/icons/x.png" }), false);
  assert.equal(unstable_doesMiddlewareMatch({ config, url: "/cards" }), true);
});
