// The proxy tells route handlers who the caller is through the `x-user-id`
// request header. Requests that the proxy matcher skips reach the app with
// whatever headers the client sent, so a bare `x-user-id` must never be
// accepted as proof of identity: only a value that carries the proxy's HMAC
// proof is.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  USER_ID_HEADER,
  USER_ID_PROOF_HEADER,
  clearUserId,
  resolveUserId,
  stampUserId,
} from "../lib/supabase/user-id-header";

const SECRET = "test-signing-secret";
const VICTIM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function sessionLookup(result: string | null) {
  const calls = { count: 0 };
  const lookup = async () => {
    calls.count++;
    return result;
  };
  return { calls, lookup };
}

test("a client-supplied x-user-id without a proof is ignored and the session decides", async () => {
  const headers = new Headers({ [USER_ID_HEADER]: VICTIM });
  const session = sessionLookup(null);
  assert.equal(await resolveUserId(headers, session.lookup, SECRET), null);
  assert.equal(session.calls.count, 1);
});

test("a client-supplied proof that the server did not sign is ignored", async () => {
  const headers = new Headers({ [USER_ID_HEADER]: VICTIM, [USER_ID_PROOF_HEADER]: "forged" });
  const session = sessionLookup(null);
  assert.equal(await resolveUserId(headers, session.lookup, SECRET), null);
});

test("an id that the proxy stamped is accepted without a second session lookup", async () => {
  const headers = new Headers();
  await stampUserId(headers, VICTIM, SECRET);
  const session = sessionLookup(null);
  assert.equal(await resolveUserId(headers, session.lookup, SECRET), VICTIM);
  assert.equal(session.calls.count, 0);
});

test("the proof of one user does not vouch for another user id", async () => {
  const headers = new Headers();
  await stampUserId(headers, OTHER, SECRET);
  headers.set(USER_ID_HEADER, VICTIM);
  const session = sessionLookup(OTHER);
  assert.equal(await resolveUserId(headers, session.lookup, SECRET), OTHER);
  assert.equal(session.calls.count, 1);
});

test("a proof signed with another key is rejected", async () => {
  const headers = new Headers();
  await stampUserId(headers, VICTIM, "another-secret");
  const session = sessionLookup(null);
  assert.equal(await resolveUserId(headers, session.lookup, SECRET), null);
});

test("without a signing key the header is never trusted", async () => {
  const headers = new Headers();
  await stampUserId(headers, VICTIM, undefined);
  assert.equal(headers.get(USER_ID_PROOF_HEADER), null);
  headers.set(USER_ID_PROOF_HEADER, "anything");
  const session = sessionLookup(null);
  assert.equal(await resolveUserId(headers, session.lookup, undefined), null);
  assert.equal(session.calls.count, 1);
});

test("clearUserId drops a client-supplied id and proof", () => {
  const headers = new Headers({ [USER_ID_HEADER]: VICTIM, [USER_ID_PROOF_HEADER]: "x", accept: "text/html" });
  clearUserId(headers);
  assert.equal(headers.get(USER_ID_HEADER), null);
  assert.equal(headers.get(USER_ID_PROOF_HEADER), null);
  assert.equal(headers.get("accept"), "text/html");
});

// The two call sites cannot run outside a Next request, so pin their wiring by
// source: the proxy must stamp through stampUserId, and getCurrentUserId must
// resolve through resolveUserId instead of reading the bare header.
test("the proxy stamps the id with its proof and clears client values first", () => {
  const source = readFileSync(new URL("../lib/supabase/middleware.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /headers\.set\(\s*USER_ID_HEADER/);
  assert.equal(source.match(/await stampUserId\(req\.headers,/g)?.length, 2);
  const clear = source.indexOf("clearUserId(req.headers)");
  assert.ok(clear !== -1 && clear < source.indexOf("stampUserId(req.headers"));
});

test("getCurrentUserId accepts the header only through resolveUserId", () => {
  const source = readFileSync(new URL("../lib/current-user.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /\.get\(\s*USER_ID_HEADER\s*\)/);
  assert.match(source, /resolveUserId\(\s*await headers\(\)/);
});
