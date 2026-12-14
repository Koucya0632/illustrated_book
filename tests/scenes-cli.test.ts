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

test("publish wants the code of every scene", () => {
  const { status, stderr } = scenes("publish", "cafe@1a2b3c4d", "taxi");
  assert.equal(status, 1);
  assert.match(stderr, /taxi/);
});
