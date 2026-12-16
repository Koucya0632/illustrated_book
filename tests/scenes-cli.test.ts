import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

/** No command here gets as far as the database. */
const scenes = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "scripts/scenes.ts", ...args], {
  encoding: "utf8", env: { ...process.env, DATABASE_URL: "postgres://nobody@127.0.0.1:1/none" },
});

test("rollback takes one scene, so nobody believes it took back two", () => {
  for (const args of [["rollback"], ["rollback", "cafe", "taxi"]]) {
    const { status, stderr } = scenes(...args);
    assert.equal(status, 1, args.join(" "));
    assert.match(stderr, /one scene id/);
  }
});

test("publish takes the one code the Debug app shows above the list", () => {
  for (const args of [["publish"], ["publish", "cafe@1a2b3c4d"], ["publish", "1a2b3c4d", "5e6f7a8b"]]) {
    const { status, stderr } = scenes(...args);
    assert.equal(status, 1, args.join(" "));
    assert.match(stderr, /one catalogue code/);
  }
});

test("discard takes one scene", () => {
  for (const args of [["discard"], ["discard", "cafe", "taxi"]]) {
    const { status, stderr } = scenes(...args);
    assert.equal(status, 1, args.join(" "));
    assert.match(stderr, /one scene id/);
  }
});
