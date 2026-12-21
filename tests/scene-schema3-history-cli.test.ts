import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

function run(url?: string) {
  const env = { ...process.env };
  delete env.DATABASE_URL;
  if (url !== undefined) env.DATABASE_URL = url;
  return spawnSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/scenes-schema3-history.ts"], { env, encoding: "utf8" });
}

test("history CLI fails without a URL and masks an invalid URL", () => {
  const missing = run();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no connection was attempted/);
  const invalid = run("not-a-url-SECRET_SENTINEL");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Read-only inspection failed/);
  assert.doesNotMatch(invalid.stdout + invalid.stderr, /SECRET_SENTINEL/);
});
