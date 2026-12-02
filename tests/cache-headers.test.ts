import assert from "node:assert/strict";
import test from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { etagMatches, negotiateEncoding, publicJson, readLearningDirection } from "../lib/cache-headers";

const catalogue = {
  words: Array.from({ length: 200 }, (_, i) => ({ id: `word-${i}`, word: `word ${i}`, chinese: "字" })),
};

function request(headers: Record<string, string> = {}) {
  return new Request("https://example.test/api/words?lang=zh-Hant&learning=zh-en", { headers });
}

async function bodyBytes(response: Response) {
  return Buffer.from(await response.arrayBuffer());
}

test("catalogue is sent as brotli when the caller accepts it", async () => {
  const response = publicJson(catalogue, request({ "accept-encoding": "gzip, deflate, br" }), true, true);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-encoding"), "br");
  assert.equal(response.headers.get("vary"), "Accept-Encoding");
  assert.match(response.headers.get("etag") ?? "", /^W\/"/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const raw = await bodyBytes(response);
  assert.ok(raw.length < JSON.stringify(catalogue).length / 3);
  assert.deepEqual(JSON.parse(brotliDecompressSync(raw).toString("utf8")), catalogue);
});

test("catalogue falls back to gzip, and to plain JSON without Accept-Encoding", async () => {
  const gzipped = publicJson(catalogue, request({ "accept-encoding": "gzip" }), true);
  assert.equal(gzipped.headers.get("content-encoding"), "gzip");
  assert.deepEqual(JSON.parse(gunzipSync(await bodyBytes(gzipped)).toString("utf8")), catalogue);

  const plain = publicJson(catalogue, request(), true);
  assert.equal(plain.headers.get("content-encoding"), null);
  assert.equal(plain.headers.get("vary"), "Accept-Encoding");
  assert.match(plain.headers.get("etag") ?? "", /^"/);
  assert.deepEqual(JSON.parse((await bodyBytes(plain)).toString("utf8")), catalogue);
});

test("small bodies stay uncompressed", () => {
  const response = publicJson({ destinations: [] }, request({ "accept-encoding": "br" }));
  assert.equal(response.headers.get("content-encoding"), null);
  assert.equal(response.headers.get("vary"), null);
});

test("revalidation through Cloudflare's weakened ETag returns 304", () => {
  const first = publicJson(catalogue, request({ "accept-encoding": "br" }), true);
  const strong = publicJson(catalogue, request(), true).headers.get("etag")!;
  const weak = first.headers.get("etag")!;

  for (const ifNoneMatch of [weak, strong, `W/${strong}`, `"other", ${weak}`]) {
    const again = publicJson(catalogue, request({ "accept-encoding": "br", "if-none-match": ifNoneMatch }), true);
    assert.equal(again.status, 304, ifNoneMatch);
    assert.equal(again.headers.get("etag"), weak);
    assert.equal(again.headers.get("cache-control"), "public, max-age=60");
  }
  const changed = publicJson(catalogue, request({ "if-none-match": '"stale"' }), true);
  assert.equal(changed.status, 200);
});

test("negotiateEncoding honours q=0 and wildcards", () => {
  assert.equal(negotiateEncoding("br;q=0, gzip"), "gzip");
  assert.equal(negotiateEncoding("gzip;q=0.5, br;q=1.0"), "br");
  assert.equal(negotiateEncoding("identity"), null);
  assert.equal(negotiateEncoding("*"), "br");
  assert.equal(negotiateEncoding("*, br;q=0"), "gzip");
  assert.equal(negotiateEncoding(null), null);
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
