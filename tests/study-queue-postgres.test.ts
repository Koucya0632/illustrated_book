// The study queue and its counts against real PostgreSQL
// (run by scripts/test-credits-integration.mjs).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

const databaseUrl = process.env.CREDIT_TEST_DATABASE_URL;

test("the study queue serves what its counts promise", { skip: !databaseUrl }, async () => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(databaseUrl!).hostname));
  // Its own database: the other suites keep cut-down copies of the same tables.
  const name = `tuji_queue_test_${process.pid}`;
  const url = new URL(databaseUrl!);
  url.pathname = `/${name}`;
  const admin = postgres(databaseUrl!, { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const env: NodeJS.ProcessEnv = { ...process.env, QUEUE_TEST_DATABASE_URL: url.href };
    delete env.NODE_TEST_CONTEXT;
    const fixture = fileURLToPath(new URL("./study-queue-postgres.fixture.ts", import.meta.url));
    const run = spawnSync(process.execPath, ["--conditions=react-server", "--experimental-test-module-mocks",
      "--import", "tsx", "--test", fixture], { encoding: "utf8", env });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.match(run.stdout, /the counts promise only cards that come/);
  } finally {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  }
});
