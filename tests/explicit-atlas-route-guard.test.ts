import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("real route guards run under Next's server-only module condition", () => {
  const fixture = fileURLToPath(new URL("./explicit-atlas-route-guard.fixture.ts", import.meta.url));
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: "", ATLAS_SCOPED_RELEASE_REVIEW_SHA256: "" };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["--conditions=react-server", "--import", "tsx", "--test", fixture], {
    encoding: "utf8",
    env,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /actual routes fail closed/);
  assert.match(result.stdout, /legacy search without explicit destination/);
  assert.match(result.stdout, /different accounts or ETags/);
  assert.match(result.stdout, /local favorite IDs, forged subject and revision/);
  assert.match(result.stdout, /words, detail, search and categories keep same non-DB legacy results/);
});
