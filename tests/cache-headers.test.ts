import assert from "node:assert/strict";
import test from "node:test";
import { etagMatches, publicJson, readLearningDirection } from "../lib/cache-headers";

const catalogue = {
  words: Array.from({ length: 200 }, (_, i) => ({ id: `word-${i}`, word: `word ${i}`, chinese: "字" })),
};

function request(headers: Record<string, string> = {}) {
  return new Request("https://example.test/api/words?lang=zh-Hant&learning=zh-en", { headers });
}

test("the body is left to Next to compress, and says it varies", async () => {
  for (const encoding of ["gzip, deflate, br", "identity"]) {
    const response = publicJson(catalogue, request({ "accept-encoding": encoding }), true, true);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/json");
    assert.equal(response.headers.get("content-encoding"), null);
    assert.equal(response.headers.get("vary"), "Accept-Encoding");
    assert.equal(response.headers.get("cache-control"), "no-store");
    // One tag names the gzipped and the plain body, so it can only be weak.
    assert.match(response.headers.get("etag") ?? "", /^W\/"/);
    assert.deepEqual(await response.json(), catalogue);
  }
});

test("a client revalidating with a weak, strong or older tag gets 304", () => {
  const weak = publicJson(catalogue, request(), true).headers.get("etag")!;
  // Before 2026-12-23 uncompressed replies carried the same tag without W/.
  const strong = weak.replace(/^W\//, "");

  for (const ifNoneMatch of [weak, strong, `"other", ${weak}`]) {
    const again = publicJson(catalogue, request({ "if-none-match": ifNoneMatch }), true);
    assert.equal(again.status, 304, ifNoneMatch);
    assert.equal(again.headers.get("etag"), weak);
    assert.equal(again.headers.get("vary"), "Accept-Encoding");
    assert.equal(again.headers.get("cache-control"), "public, max-age=60");
  }
  const changed = publicJson(catalogue, request({ "if-none-match": '"stale"' }), true);
  assert.equal(changed.status, 200);
});

test("etagMatches uses weak comparison", () => {
  assert.equal(etagMatches('W/"a"', '"a"'), true);
  assert.equal(etagMatches('"a"', 'W/"a"'), true);
  assert.equal(etagMatches("*", '"a"'), true);
  assert.equal(etagMatches('"b"', '"a"'), false);
  assert.equal(etagMatches(null, '"a"'), false);
});

test("explicit English direction overrides a stale Japanese fallback", () => {
  const request = new Request(
    "https://example.test/api/users/custom-words?lang=ja&learning=zh-en",
  );

  assert.equal(readLearningDirection(request, "zh-ja"), "zh-en");
});

test("explicit Japanese direction overrides a stale English fallback", () => {
  const request = new Request(
    "https://example.test/api/users/custom-words?lang=ja&learning=zh-ja",
  );

  assert.equal(readLearningDirection(request, "zh-en"), "zh-ja");
});

test("missing or invalid direction uses the fallback", () => {
  assert.equal(
    readLearningDirection(
      new Request("https://example.test/api/users/custom-words?lang=ja"),
      "zh-ja",
    ),
    "zh-ja",
  );
  assert.equal(
    readLearningDirection(
      new Request(
        "https://example.test/api/users/custom-words?lang=ja&learning=unknown",
      ),
      "zh-en",
    ),
    "zh-en",
  );
});
