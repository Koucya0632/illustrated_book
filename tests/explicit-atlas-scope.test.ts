import assert from "node:assert/strict";
import test from "node:test";
import { explicitAtlasNoStoreJson, parseExplicitAtlasScope } from "../lib/explicit-atlas-scope";

const request = (query: string) => new Request(`https://example.invalid/api/words${query}`);

test("explicit destination and learning remain independent in all four combinations", () => {
  for (const destination of ["japan", "australia"]) {
    for (const learning of ["zh-en", "zh-ja"]) {
      assert.deepEqual(parseExplicitAtlasScope(request(`?regionalProjection=1&destination=${destination}&learning=${learning}&lang=en`)), {
        kind: "explicit", destination, learning, lang: "en",
      });
    }
  }
});

test("legacy requests and omitted destination are not reinterpreted", () => {
  for (const query of ["", "?learning=zh-en", "?destination=japan&learning=zh-en", "?lang=bad&learning=bad", "?regionalProjection=1&learning=bad"]) {
    assert.deepEqual(parseExplicitAtlasScope(request(query)), { kind: "legacy" });
  }
});

test("explicit-scope requests reject missing, malformed or duplicated values", () => {
  const queries = [
    "?regionalProjection=", "?regionalProjection=0&regionalProjection=1", "?regionalProjection=1&regionalProjection=0",
    "?regionalProjection=1&regionalProjection=", "?regionalProjection=1&regionalProjection=1",
    "?regionalProjection=1&destination=", "?regionalProjection=1&destination=mars&learning=zh-ja",
    "?regionalProjection=1&destination=japan", "?regionalProjection=1&destination=japan&learning=bad",
    "?regionalProjection=1&destination=japan&learning=zh-ja&lang=bad", "?regionalProjection=1&destination=japan&learning=zh-ja&lang=",
    "?regionalProjection=1&destination=japan&destination=australia&learning=zh-ja",
    "?regionalProjection=1&destination=japan&learning=zh-en&learning=zh-ja",
    "?regionalProjection=1&destination=japan&learning=zh-ja&lang=en&lang=ja",
    "?regionalProjection=1&destination=japan&learning=zh-ja&textPractice=0&textPractice=1",
  ];
  for (const query of queries) assert.equal(parseExplicitAtlasScope(request(query)).kind, "invalid", query);
});

test("explicit-scope responses use no-store on success and errors regardless of caller headers", async () => {
  for (const status of [200, 400, 500, 503]) {
    const response = explicitAtlasNoStoreJson({ ok: status === 200 }, status);
    assert.equal(response.status, status);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(response.headers.get("Vercel-CDN-Cache-Control"), "no-store");
    assert.deepEqual(await response.json(), { ok: status === 200 });
  }
});

test("separate authenticated requests carry no shared state or shared cached response", async () => {
  const url = "https://example.invalid/api/words?regionalProjection=1&destination=japan&learning=zh-en";
  for (const credential of ["test-account-A", "test-account-B"]) {
    const req = new Request(url, { headers: { Authorization: credential } });
    assert.equal(parseExplicitAtlasScope(req).kind, "explicit");
    // Synthetic marker only; the helper never reads or returns credentials.
    const response = explicitAtlasNoStoreJson({ marker: credential.endsWith("A") ? "A" : "B" });
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(response.headers.get("Vercel-CDN-Cache-Control"), "no-store");
    assert.deepEqual(await response.json(), { marker: credential.endsWith("A") ? "A" : "B" });
    assert.equal(response.headers.get("Authorization"), null);
  }
});
