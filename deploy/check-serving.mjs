// Run after `gcloud run deploy`: is the commit just deployed the one serving?
//
//   gcloud run services describe tuji-web --format=json | node deploy/check-serving.mjs <commit>
//
// A deploy only creates a revision; where traffic goes is a separate setting on
// the service. From 2026-11-28 to 12-02 traffic was pinned by name to a
// revision deployed by hand, so every deploy from main went green while
// serving 0%. Exits 1 with the reasons when the new revision is not serving all
// traffic, or when traffic no longer follows the latest revision.

import { pathToFileURL } from "node:url";

/** @param {any} service `gcloud run services describe --format=json` @param {string} commit */
export function servingProblems(service, commit) {
  const problems = [];
  const status = service?.status ?? {};
  const env = service?.spec?.template?.spec?.containers?.[0]?.env ?? [];
  const deployed = env.find((e) => e.name === "VERCEL_GIT_COMMIT_SHA")?.value;
  if (deployed !== commit) {
    problems.push(`the service's latest configuration is commit ${deployed ?? "(none)"}, not ${commit}: another deploy ran after this one`);
  }
  const ready = (status.conditions ?? []).find((c) => c.type === "Ready");
  if (status.observedGeneration !== service?.metadata?.generation || ready?.status !== "True") {
    problems.push(`the service is not ready (Ready=${ready?.status ?? "?"}${ready?.message ? `: ${ready.message}` : ""})`);
  }
  const latest = status.latestCreatedRevisionName;
  if (status.latestReadyRevisionName !== latest) {
    problems.push(`the new revision ${latest} is not ready; the latest ready one is ${status.latestReadyRevisionName}`);
  }
  const share = (status.traffic ?? [])
    .filter((t) => t.revisionName === latest)
    .reduce((sum, t) => sum + (t.percent ?? 0), 0);
  if (share !== 100) {
    const where = (status.traffic ?? [])
      .filter((t) => t.percent)
      .map((t) => `${t.percent}% ${t.revisionName}`)
      .join(", ");
    problems.push(`the new revision ${latest} serves ${share}% of traffic (${where || "no traffic"})`);
  }
  const follows = (service?.spec?.traffic ?? []).some((t) => t.latestRevision && t.percent === 100);
  if (!follows) {
    problems.push("traffic is pinned to named revisions instead of following the latest one, so later deploys will not serve either");
  }
  return problems;
}

const HOW_TO_FIX = `
A pinned revision may carry a fix that is not on main (on 2026-11-28 it was the
example-audio fix): find out why before moving traffic. Then, from a revision
built from main that has everything the pinned one had:

  gcloud run services describe tuji-web --project=tuji-web-prod --region=asia-northeast1 --format='yaml(spec.traffic,status.traffic)'
  gcloud run services update-traffic tuji-web --project=tuji-web-prod --region=asia-northeast1 --to-latest
`;

async function main() {
  const commit = process.argv[2];
  if (!commit) {
    console.error("usage: gcloud run services describe tuji-web --format=json | node deploy/check-serving.mjs <commit>");
    return 2;
  }
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const service = JSON.parse(input);
  const problems = servingProblems(service, commit);
  for (const p of problems) console.error(`::error::${p}`);
  if (problems.some((p) => /traffic/.test(p))) console.error(HOW_TO_FIX);
  if (problems.length) return 1;
  console.log(`serving: ${commit} on ${service.status.latestReadyRevisionName}, 100% of traffic, following the latest revision`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code));
}
