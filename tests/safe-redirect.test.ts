import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { safeNextPath } from "../lib/safe-redirect";

// `next` comes from the URL and decides where the browser goes right after a
// real sign-in. Only a path on this site may come out; a browser drops tabs and
// newlines and reads `\` as `/`, so the check must read the value the same way.

test("same-site paths pass through", () => {
  for (const path of ["/me", "/word/abc", "/admin?x=1", "/cards#top", "/travel/tokyo?spot=1#map"]) {
    assert.equal(safeNextPath(path, "/fallback"), path);
  }
});

test("anything that leaves the site falls back", () => {
  for (const next of [
    "https://evil.example", "//evil.example", "/\\evil.example", "javascript:alert(1)", "",
    "/\t/evil.example", "/\n/evil.example", "/\r\n/evil.example", "\t//evil.example",
    "/\t\\evil.example", "/\\\\evil.example", " //evil.example", "evil.example",
  ]) {
    assert.equal(safeNextPath(next, "/fallback"), "/fallback", JSON.stringify(next));
  }
});

test("a value that is not a string falls back", () => {
  for (const next of [undefined, null, 42, ["/me"], { path: "/me" }]) {
    assert.equal(safeNextPath(next, "/fallback"), "/fallback");
  }
});

test("the OAuth callback uses the shared check instead of its own", () => {
  const source = readFileSync(new URL("../app/auth/callback/route.ts", import.meta.url), "utf8");
  assert.match(source, /safeNextPath\(/);
  assert.doesNotMatch(source, /startsWith\("\/\/"\)/);
});
