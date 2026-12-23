// Next compresses Route Handler responses itself (16.4.6+). These tests send our
// responses the way its server does and read them back as a client would, so an
// upgrade that stops compressing, or mislabels a body, fails here.

import assert from "node:assert/strict";
import { createServer, get, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createGunzip, gunzipSync } from "node:zlib";
import { NodeNextRequest, NodeNextResponse } from "next/dist/server/base-http/node";
import { sendResponse } from "next/dist/server/send-response";
// @ts-expect-error Next vendors this package without types.
import compression from "next/dist/compiled/compression";
import { publicJson } from "../lib/cache-headers";

const catalogue = {
  words: Array.from({ length: 200 }, (_, i) => ({ id: `word-${i}`, word: `word ${i}`, chinese: "字" })),
};

async function throughNext(
  respond: (req: Request) => Response,
  acceptEncoding: string | null,
  read: (res: IncomingMessage) => Promise<void>,
) {
  const compress = compression();
  const server = createServer((req, res) => {
    compress(req, res, () => {});
    const request = new Request("https://example.test/api/words", { headers: req.headers as Record<string, string> });
    void sendResponse(new NodeNextRequest(req), new NodeNextResponse(res), respond(request));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const headers = acceptEncoding ? { "accept-encoding": acceptEncoding } : {};
    await read(await new Promise<IncomingMessage>((resolve, reject) => {
      get({ host: "127.0.0.1", port, agent: false, headers }, resolve).on("error", reject);
    }));
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

async function bytes(res: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(chunk);
  return Buffer.concat(chunks);
}

test("the catalogue reaches a client gzipped, labelled and readable", async () => {
  await throughNext((req) => publicJson(catalogue, req), "gzip, br", async (res) => {
    assert.equal(res.headers["content-encoding"], "gzip");
    assert.match(res.headers.vary ?? "", /accept-encoding/i);
    const raw = await bytes(res);
    assert.ok(raw.length < JSON.stringify(catalogue).length / 3, `${raw.length} bytes`);
    assert.deepEqual(JSON.parse(gunzipSync(raw).toString("utf8")), catalogue);
  });
});

test("a client that cannot take gzip gets plain JSON", async () => {
  for (const accept of [null, "identity", "br"]) {
    await throughNext((req) => publicJson(catalogue, req), accept, async (res) => {
      assert.equal(res.headers["content-encoding"], undefined, String(accept));
      assert.deepEqual(JSON.parse((await bytes(res)).toString("utf8")), catalogue);
    });
  }
});

test("a streamed answer arrives line by line, not all at the end", { timeout: 10_000 }, async () => {
  let finish!: () => void;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"type":"text"}\n'));
      finish = () => { controller.enqueue(new TextEncoder().encode('{"type":"done"}\n')); controller.close(); };
    },
  });
  const respond = () => new Response(stream, { headers: { "Content-Type": "application/x-ndjson" } });
  await throughNext(respond, "gzip", async (res) => {
    const body = res.headers["content-encoding"] === "gzip" ? res.pipe(createGunzip()) : res;
    const lines = body[Symbol.asyncIterator]();
    // The second line does not exist until the first has been read.
    assert.equal(String((await lines.next()).value), '{"type":"text"}\n');
    finish();
    assert.equal(String((await lines.next()).value), '{"type":"done"}\n');
  });
});
