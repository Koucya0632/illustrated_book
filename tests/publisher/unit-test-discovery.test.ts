import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverUnitTests } from "../../scripts/unit-test-discovery.mjs";

test("test discovery includes root and arbitrary nested suites, not non-tests", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "tuji-test-discovery-"));
  try {
    mkdirSync(path.join(root, "nested", "deeper"), { recursive: true });
    for (const name of ["root.test.ts", "nested/one.test.ts", "nested/deeper/two.test.ts", "nested/not-test.ts"]) {
      writeFileSync(path.join(root, name), "");
    }
    assert.deepEqual(discoverUnitTests(root).map((name: string) => path.relative(root, name)), [
      "nested/deeper/two.test.ts", "nested/one.test.ts", "root.test.ts",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
