// Pins deploy/check-serving.mjs, the deploy step that fails when the commit
// just deployed is not the one serving (2026-11-28 → 12-02 every deploy went
// green at 0% traffic).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { servingProblems } from "../deploy/check-serving.mjs";

const commit = "56e7a81cbfdbc94a812751d1a3adb0beb57c6a85";
const script = fileURLToPath(new URL("../deploy/check-serving.mjs", import.meta.url));

// The shape `gcloud run services describe --format=json` returned on 2026-12-02.
interface Shape {
  sha?: string;
  latestCreated?: string;
  latestReady?: string;
  ready?: string;
  specTraffic?: object[];
  statusTraffic?: object[];
}

function service(shape: Shape = {}) {
  const { sha = commit, latestCreated = "tuji-web-00025-n42", ready = "True" } = shape;
  const latestReady = shape.latestReady ?? latestCreated;
  const specTraffic = shape.specTraffic ?? [{ latestRevision: true, percent: 100 }];
  const statusTraffic = shape.statusTraffic ?? [{ latestRevision: true, percent: 100, revisionName: latestReady }];
  return {
    metadata: { generation: 30 },
    spec: {
      template: { spec: { containers: [{ env: [{ name: "NODE_ENV", value: "production" }, { name: "VERCEL_GIT_COMMIT_SHA", value: sha }] }] } },
      traffic: specTraffic,
    },
    status: {
      observedGeneration: 30,
      conditions: [{ type: "Ready", status: ready }],
      latestCreatedRevisionName: latestCreated,
      latestReadyRevisionName: latestReady,
      traffic: statusTraffic,
    },
  };
}

test("a deploy serving all traffic, with traffic following the latest revision, passes", () => {
  assert.deepEqual(servingProblems(service(), commit), []);
});

test("the 2026-12-01 deploy: a new revision built, traffic pinned to a hand-deployed one", () => {
  const problems = servingProblems(
    service({
      latestCreated: "tuji-web-00024-29g",
      latestReady: "tuji-web-00023-hib",
      specTraffic: [{ revisionName: "tuji-web-00023-hib", percent: 100 }],
      statusTraffic: [{ revisionName: "tuji-web-00023-hib", percent: 100 }],
    }),
    commit,
  );
  assert.ok(problems.some((p) => p.includes("serves 0% of traffic (100% tuji-web-00023-hib)")), problems.join("\n"));
  assert.ok(problems.some((p) => p.includes("pinned")));
});

test("traffic pinned by name to the new revision still fails: the next deploy would not serve", () => {
  const problems = servingProblems(service({ specTraffic: [{ revisionName: "tuji-web-00025-n42", percent: 100 }] }), commit);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /pinned/);
});

test("a split, a revision that never became ready, or another commit each fail", () => {
  const split = servingProblems(service({
    statusTraffic: [{ revisionName: "tuji-web-00025-n42", percent: 90 }, { revisionName: "tuji-web-00024-29g", percent: 10 }],
  }), commit);
  assert.ok(split.some((p) => p.includes("serves 90%")));
  assert.ok(servingProblems(service({ latestReady: "tuji-web-00024-29g" }), commit).some((p) => p.includes("is not ready")));
  assert.ok(servingProblems(service({ ready: "False" }), commit).some((p) => p.includes("Ready=False")));
  assert.ok(servingProblems(service({ sha: "af91920" }), commit).some((p) => p.includes("another deploy ran")));
});

test("the deploy workflow runs the check on the service it just deployed", () => {
  const workflow = readFileSync(new URL("../.github/workflows/deploy-cloud-run.yml", import.meta.url), "utf8");
  const deploy = workflow.indexOf("gcloud run deploy tuji-web");
  const check = workflow.search(/gcloud run services describe tuji-web [^\n]*--format=json\s*\n\s*\| node deploy\/check-serving\.mjs "\$GITHUB_SHA"/);
  assert.ok(deploy > 0 && check > deploy, "the check must follow the deploy step");
});

test("the command exits 1 with the reasons and the fix, and 0 when serving", () => {
  const run = (input: object) => spawnSync(process.execPath, [script, commit], { input: JSON.stringify(input), encoding: "utf8" });
  const ok = run(service());
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /100% of traffic/);
  const pinned = run(service({ specTraffic: [{ revisionName: "tuji-web-00023-hib", percent: 100 }], statusTraffic: [{ revisionName: "tuji-web-00023-hib", percent: 100 }] }));
  assert.equal(pinned.status, 1);
  assert.match(pinned.stderr, /::error::/);
  assert.match(pinned.stderr, /update-traffic tuji-web .* --to-latest/);
});
