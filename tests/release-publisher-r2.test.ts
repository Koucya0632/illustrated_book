import assert from "node:assert/strict";
import { createServer } from "node:http";
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import test from "node:test";
import { liveStoragePort, storageTarget } from "../lib/catalogue/publish/storage";

const environment = {
  NODE_ENV: "test" as const,
  R2_ACCOUNT_ID: "a".repeat(32),
  R2_BUCKET: "publisher-fixture",
  R2_ACCESS_KEY_ID: "fixture",
  R2_SECRET_ACCESS_KEY: "fixture",
  NEXT_PUBLIC_ASSET_BASE_URL: "https://assets.fixture.test",
};

test("the publisher binds the S3 endpoint and public origin to one target", () => {
  const target = storageTarget(environment);
  assert.equal(target.backend, "r2");
  assert.notEqual(storageTarget({ ...environment, R2_BUCKET: "another-bucket" }).fingerprint, target.fingerprint);
  assert.notEqual(storageTarget({ ...environment, R2_FORCE_PATH_STYLE: "true" }).fingerprint, target.fingerprint);
  assert.throws(() => liveStoragePort({ ...environment, R2_ENDPOINT: "https://elsewhere.test" }), /differs from the configured account/);
  assert.throws(() => liveStoragePort({ ...environment, NEXT_PUBLIC_ASSET_BASE_URL: "http://assets.fixture.test" }), /HTTPS/);
});

test("atomic create request and full direct/public verification with a real loopback HTTP server", async (t) => {
  const artifact = Buffer.from("reviewed fixture media");
  const key = "word-images/fixture/object.webp";
  let responseBytes = artifact;
  let redirectStatus: number | undefined;
  let sinkHits = 0;
  const server = createServer((request, response) => {
    if (request.url === "/sink") {
      sinkHits++;
    } else if (redirectStatus) {
      response.writeHead(redirectStatus, { location: "/sink" }).end();
      return;
    } else {
      assert.equal(request.url, `/${key}`);
    }
    response.writeHead(200, { "content-type": "image/webp" }).end(responseBytes);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const localhost = `http://127.0.0.1:${address.port}`;
  const fetchOriginal = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url: string, options: RequestInit) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, environment.NEXT_PUBLIC_ASSET_BASE_URL);
    return fetchOriginal(`${localhost}${parsed.pathname}`, options);
  });

  let stored = false;
  t.mock.method(S3Client.prototype, "send", async (command: ListObjectsV2Command | PutObjectCommand | GetObjectCommand) => {
    assert.equal(command.input.Bucket, environment.R2_BUCKET);
    if (command instanceof ListObjectsV2Command) {
      assert.equal(command.input.Prefix, "word-images/");
      return { Contents: stored ? [{ Key: key }] : [] };
    }
    assert.equal(command.input.Key, key);
    if (command instanceof PutObjectCommand) {
      assert.equal(command.input.IfNoneMatch, "*");
      if (stored) throw Object.assign(new Error("precondition failed"), { $metadata: { httpStatusCode: 412 } });
      stored = true;
      return {};
    }
    assert.ok(command instanceof GetObjectCommand && stored);
    return { Body: { transformToByteArray: async () => artifact }, ContentType: "image/webp" };
  });

  const storage = liveStoragePort(environment);
  assert.deepEqual(await storage.list("word-images"), []);
  const url = await storage.put("word-images", "fixture/object.webp", artifact, "image/webp");
  assert.deepEqual(await storage.list("word-images"), ["fixture/object.webp"]);
  await assert.rejects(storage.put("word-images", "fixture/object.webp", Buffer.from("overwrite"), "image/webp"), /precondition failed/);
  assert.deepEqual((await storage.fetch(url)).bytes, artifact);
  await assert.rejects(storage.fetch("https://wrong.fixture.test/word-images/fixture/object.webp"), /differs from its target/);

  responseBytes = Buffer.from("incorrect fixture media");
  await assert.rejects(storage.fetch(url), /direct and public responses differ/);

  for (const code of [301, 302, 303, 307, 308]) {
    redirectStatus = code;
    await assert.rejects(storage.fetch(url), /fetch failed/);
  }
  assert.equal(sinkHits, 0);
  assert.ok((await fetchOriginal(`${localhost}/${key}`, { redirect: "follow" })).ok);
  assert.equal(sinkHits, 1);
});
