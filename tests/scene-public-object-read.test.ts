import assert from "node:assert/strict";
import test from "node:test";
import { readPublicSceneObject } from "../lib/scenes/read-public-object";

const url = "https://example.invalid/scene.json";

test("reads small streamed bytes without following redirects or using cache", async () => {
  let options: RequestInit | undefined;
  const fake: typeof fetch = async (_input, init) => { options = init; return new Response("hello"); };
  assert.equal((await readPublicSceneObject(url, fake)).toString(), "hello");
  assert.equal(options?.redirect, "error");
  assert.equal(options?.cache, "no-store");
});

test("aborts a stalled fetch and a stalled response body within the bound", async () => {
  let signal: AbortSignal | undefined;
  const stalledFetch: typeof fetch = async (_input, init) => {
    signal = init?.signal as AbortSignal;
    return new Promise(() => {});
  };
  await assert.rejects(readPublicSceneObject(url, stalledFetch, 25), /timed out/);
  assert.equal(signal?.aborted, true);
  let cancelled = false;
  const stalledBody: typeof fetch = async () => new Response(new ReadableStream({
    pull: () => new Promise(() => {}), cancel: () => { cancelled = true; },
  }));
  await assert.rejects(readPublicSceneObject(url, stalledBody, 25), /timed out/);
  assert.equal(cancelled, true);
});

test("rejects and cancels oversized streaming data before reading the rest", async () => {
  let cancelled = false;
  let reads = 0;
  const fake: typeof fetch = async () => new Response(new ReadableStream({
    pull(controller) { reads++; controller.enqueue(new Uint8Array(6)); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 }));
  await assert.rejects(readPublicSceneObject(url, fake, 1000, 10), /exceeds/);
  assert.equal(reads, 2);
  assert.equal(cancelled, true);
});

test("fails closed for HTTP errors, oversized length, and redirect errors", async () => {
  await assert.rejects(readPublicSceneObject(url, async () => new Response("", { status: 503 })), /HTTP 503/);
  await assert.rejects(readPublicSceneObject(url, async () => new Response("x", { headers: { "content-length": "100" } }), 1000, 10), /exceeds/);
  await assert.rejects(readPublicSceneObject(url, async () => { throw new Error("redirect refused"); }), /redirect refused/);
});

test("a fetch that ignores abort cannot begin reading after the deadline", async () => {
  let resolveFetch!: (value: Response) => void;
  let cancelled = false;
  let pulls = 0;
  const fake: typeof fetch = async () => new Promise(resolve => { resolveFetch = resolve; });
  const pending = readPublicSceneObject(url, fake, 20);
  await assert.rejects(pending, /timed out/);
  resolveFetch(new Response(new ReadableStream({
    pull() { pulls++; }, cancel() { cancelled = true; },
  }, { highWaterMark: 0 })));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(cancelled, true);
  assert.equal(pulls, 0);
});
