import assert from "node:assert/strict";
import { createServer, get, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { NodeNextRequest, NodeNextResponse } from "next/dist/server/base-http/node";
import { sendResponse } from "next/dist/server/send-response";
import { compressedJson, negotiateEncoding } from "../lib/http/compress";

const queue = {
  queue: Array.from({ length: 50 }, (_, i) => ({
    card: { id: `card-${i}`, front: "字", back: `word ${i}` },
    examples: [{ sentence: `An example sentence for word ${i}.` }],
  })),
  stats: { total: 50, due: 3 },
};

function request(headers: Record<string, string> = {}) {
  return new Request("https://example.test/api/study/queue?mode=new", { headers });
}

async function bodyBytes(response: Response) {
  return Buffer.from(await response.arrayBuffer());
}

test("negotiateEncoding honours q=0 and wildcards", () => {
  assert.equal(negotiateEncoding("br;q=0, gzip"), "gzip");
  assert.equal(negotiateEncoding("gzip;q=0.5, br;q=1.0"), "br");
  assert.equal(negotiateEncoding("identity"), null);
  assert.equal(negotiateEncoding("*"), "br");
  assert.equal(negotiateEncoding("*, br;q=0"), "gzip");
  assert.equal(negotiateEncoding(null), null);
});

test("compressedJson sends brotli and keeps the caller's headers", async () => {
  const response = compressedJson(queue, request({ "accept-encoding": "gzip, br" }), {
    headers: { "Server-Timing": "total;dur=12" },
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/json");
  assert.equal(response.headers.get("content-encoding"), "br");
  assert.equal(response.headers.get("vary"), "Accept-Encoding");
  assert.equal(response.headers.get("server-timing"), "total;dur=12");
  assert.equal(response.headers.get("etag"), null);
  const raw = await bodyBytes(response);
  assert.ok(raw.length < JSON.stringify(queue).length / 3);
  assert.deepEqual(JSON.parse(brotliDecompressSync(raw).toString("utf8")), queue);
});

test("compressedJson falls back to gzip, then to plain JSON", async () => {
  const gzipped = compressedJson(queue, request({ "accept-encoding": "gzip" }));
  assert.equal(gzipped.headers.get("content-encoding"), "gzip");
  assert.deepEqual(JSON.parse(gunzipSync(await bodyBytes(gzipped)).toString("utf8")), queue);

  const plain = compressedJson(queue, request());
  assert.equal(plain.headers.get("content-encoding"), null);
  assert.equal(plain.headers.get("vary"), "Accept-Encoding");
  assert.deepEqual(await plain.json(), queue);
});

test("compressedJson leaves small bodies alone and keeps the status", async () => {
  const response = compressedJson({ error: "queue_failed" }, request({ "accept-encoding": "br" }), {
    status: 500,
  });
  assert.equal(response.status, 500);
  assert.equal(response.headers.get("content-encoding"), null);
  assert.equal(response.headers.get("vary"), null);
  assert.deepEqual(await response.json(), { error: "queue_failed" });
});

// Next 16.4.5+ deletes Content-Encoding from Route Handler responses, so a body
// compressed here reaches the apps unlabelled and unreadable. package.json pins
// next for that reason; upgrading means moving compression out of our handlers.
test("Next sends our compressed body with its Content-Encoding", async () => {
  const server = createServer((req, res) => {
    const response = compressedJson(queue, request({ "accept-encoding": "br" }));
    void sendResponse(new NodeNextRequest(req), new NodeNextResponse(res), response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      get({ host: "127.0.0.1", port, agent: false }, resolve).on("error", reject);
    });
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk);
    assert.equal(res.headers["content-encoding"], "br");
    assert.deepEqual(JSON.parse(brotliDecompressSync(Buffer.concat(chunks)).toString("utf8")), queue);
  } finally {
    server.close();
  }
});
