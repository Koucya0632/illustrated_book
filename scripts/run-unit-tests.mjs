import { spawnSync } from "node:child_process";
import { discoverUnitTests } from "./unit-test-discovery.mjs";

const files = discoverUnitTests("tests");
if (files.length === 0) throw new Error("No unit test files found under tests");
const run = spawnSync(process.execPath, ["--import", "tsx", "--test", ...files], { stdio: "inherit" });
if (run.error) throw run.error;
process.exit(run.status ?? 1);
