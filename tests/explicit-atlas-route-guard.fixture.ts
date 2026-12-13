import assert from "node:assert/strict";
import test from "node:test";
import { GET as words } from "../app/api/words/route";
import { GET as word } from "../app/api/words/[id]/route";
import { GET as search } from "../app/api/search/route";
import { GET as categories } from "../app/api/categories/route";
import { GET as queue } from "../app/api/study/queue/route";

const routes: Array<[string, (req: Request) => Promise<Response>]> = [
  ["words", words],
  ["detail", (req) => word(req, { params: Promise.resolve({ id: "train" }) })],
  ["search", search],
  ["categories", categories],
  ["queue", queue],
];
const request = (query: string) => new Request(`https://example.invalid/api/test${query}`);

test("actual routes fail closed without applying any destination or learning combination", async () => {
  for (const [name, route] of routes) {
    for (const destination of ["japan", "australia"]) {
      for (const learning of ["zh-ja", "zh-en"]) {
        const result = await route(request(`?regionalProjection=1&destination=${destination}&learning=${learning}`));
        assert.equal(result.status, 503, `${name} ${destination} ${learning}`);
        assert.equal(result.headers.get("Cache-Control"), "no-store");
        assert.equal(result.headers.get("Vercel-CDN-Cache-Control"), "no-store");
        assert.deepEqual(await result.json(), { error: "regional projection unavailable" });
      }
    }
  }
});

test("actual routes reject invalid and repeated experimental scope without caching", async () => {
  const invalid = [
    "?regionalProjection=0&regionalProjection=1", "?regionalProjection=1&regionalProjection=0",
    "?regionalProjection=&destination=japan&learning=zh-ja",
    "?regionalProjection=1&destination=japan&destination=australia&learning=zh-ja",
    "?regionalProjection=1&destination=japan&learning=bad",
  ];
  for (const [name, route] of routes) for (const query of invalid) {
    const result = await route(request(query));
    assert.equal(result.status, 400, `${name} ${query}`);
    assert.equal(result.headers.get("Cache-Control"), "no-store");
    assert.equal(result.headers.get("Vercel-CDN-Cache-Control"), "no-store");
  }
});

test("explicit requests with different accounts or ETags always receive uncached failure", async () => {
  for (const [, route] of routes) for (const auth of ["Bearer fake-A", "Bearer fake-B"]) {
    const req = new Request("https://example.invalid/api/test?regionalProjection=1&destination=japan&learning=zh-en", {
      headers: { Authorization: auth, Cookie: "fake=session", "If-None-Match": "*" },
    });
    const result = await route(req);
    assert.equal(result.status, 503);
    assert.equal(result.headers.get("Cache-Control"), "no-store");
    assert.equal(result.headers.get("Vercel-CDN-Cache-Control"), "no-store");
    assert.deepEqual(await result.json(), { error: "regional projection unavailable" });
  }
});

test("local favorite IDs, forged subject and revision cannot enable the actual scoped detail route", async () => {
  for (const id of ["my-number-card", "tobacco-display", "unreviewed-test-word"]) {
    for (const destination of ["japan", "australia"]) for (const learning of ["zh-en", "zh-ja"]) {
      const request = new Request(`https://example.invalid/api/words/${id}?regionalProjection=1&destination=${destination}&learning=${learning}&scopeRevision=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`, {
        headers: { Authorization: "Bearer synthetic", "x-user-id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "If-Match": '"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"' },
      });
      const result = await word(request, { params: Promise.resolve({ id }) });
      assert.equal(result.status, 503);
      assert.equal(result.headers.get("Cache-Control"), "no-store");
      assert.equal(result.headers.get("Vercel-CDN-Cache-Control"), "no-store");
      assert.deepEqual(await result.json(), { error: "regional projection unavailable" });
    }
  }
});

test("legacy search without explicit destination keeps the original empty result", async () => {
  for (const query of ["", "?learning=zh-en", "?regionalProjection=1&learning=zh-en"]) {
    const response = await search(request(query));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { results: [], query: "", limit: 50 });
  }
});

test("words, detail, search and categories keep same non-DB legacy results when capability has no destination", async () => {
  for (const [name, route] of routes.filter(([name]) => name !== "queue")) {
    const before = await route(request("?learning=zh-en&lang=en"));
    const after = await route(request("?learning=zh-en&lang=en&regionalProjection=1"));
    assert.equal(after.status, before.status, name);
    assert.deepEqual(await after.json(), await before.json(), name);
    assert.equal(after.headers.get("Cache-Control"), before.headers.get("Cache-Control"), name);
    assert.equal(after.headers.get("Vercel-CDN-Cache-Control"), before.headers.get("Vercel-CDN-Cache-Control"), name);
  }
});

import { POST } from "../app/api/study/scoped-answer/route";
import { POST as receiptPOST } from "../app/api/study/scoped-answer/receipt/route";
import { POST as recoverPOST } from "../app/api/study/scoped-answer/recover/route";
import { GET as queueGET } from "../app/api/study/queue/route";

test("actual scoped answer route is closed by default and is never cached", async () => {
  const previous=process.env.ATLAS_SCOPE_SETTINGS_ENABLED;
  delete process.env.ATLAS_SCOPE_SETTINGS_ENABLED;
  try {
    for(const flag of [undefined,"1"]) {
      if(flag===undefined)delete process.env.ATLAS_SCOPE_SETTINGS_ENABLED;else process.env.ATLAS_SCOPE_SETTINGS_ENABLED=flag;
      for(const handler of [POST,receiptPOST,recoverPOST]) {
        const response=await handler(new Request("http://localhost/api/study/scoped-answer",{method:"POST",body:"{}"}));
        assert.equal(response.status,503);
        assert.equal(response.headers.get("Cache-Control"),"no-store");
        assert.equal(response.headers.get("Vercel-CDN-Cache-Control"),"no-store");
      }
      const queue=await queueGET(new Request("http://localhost/api/study/queue?regionalProjection=1&destination=japan&learning=zh-en&textPractice=1"));
      assert.equal(queue.status,503);
      assert.equal(queue.headers.get("Cache-Control"),"no-store");
      assert.equal(queue.headers.get("Vercel-CDN-Cache-Control"),"no-store");
    }
  } finally {
    if(previous===undefined)delete process.env.ATLAS_SCOPE_SETTINGS_ENABLED;
    else process.env.ATLAS_SCOPE_SETTINGS_ENABLED=previous;
  }
});
