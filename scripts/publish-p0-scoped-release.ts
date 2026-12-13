import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { getSql } from "../lib/db";
import { explicitPolicyDigest } from "../lib/explicit-atlas-policy";
import { sha256 } from "../lib/catalogue/publish/plan";
import { databaseHostFingerprint } from "../lib/catalogue/publish/publish";
import { publishScopedReleaseBatch, type ScopedReleaseBatch } from "../lib/catalogue/publish/scoped-release-publish";
import { verifyAllRemoteObjects, type RemoteObjectEvidence } from "../lib/catalogue/publish/storage";

type CandidateProposals = {releases: ScopedReleaseBatch["releases"]};
type ReviewRecord = {
  decision: "approved";
  reviewer: string;
  reviewedAt: string;
  manifestSha256ByScope: Record<string, string>;
};

function mediaForBatch(batch: ScopedReleaseBatch) {
  const media = new Map<string, RemoteObjectEvidence>();
  function add(asset: {url: string; fileSha256: string}, mimeType: string, pathPrefix: string) {
    const url = new URL(asset.url);
    assert(url.origin === "https://img.nexflow.team" && !url.username && !url.password && !url.search && !url.hash &&
      url.pathname.startsWith(pathPrefix), "Release media must use its official CDN path");
    assert.match(asset.fileSha256, /^[a-f0-9]{64}$/);
    const prior = media.get(url.href);
    assert(!prior || (prior.contentSha256 === asset.fileSha256 && prior.mimeType === mimeType), "Conflicting release media hashes");
    media.set(url.href, {key: url.pathname, url: url.href, contentSha256: asset.fileSha256, mimeType});
  }
  for (const {manifest} of batch.releases) {
    for (const {candidate} of manifest.entries) {
      add(candidate.image, "image/webp", "/word-images/");
      for (const clips of [candidate.headwordAudio, ...candidate.examples.map(example => example.audio)]) {
        for (const clip of Object.values(clips)) add(clip, "audio/mpeg", "/word-audio/");
      }
    }
  }
  return [...media.values()];
}

async function main() {
  const {values} = parseArgs({options: {
    proposals: {type: "string"}, inventory: {type: "string"}, review: {type: "string"},
    apply: {type: "boolean"}, "confirm-plan": {type: "string"},
  }});
  assert(values.proposals && values.inventory && values.review, "Provide --proposals, --inventory and --review");
  assert(Boolean(values.apply) === Boolean(values["confirm-plan"]), "--apply and --confirm-plan are required together");
  assert(process.env.DATABASE_URL, "DATABASE_URL is required");
  const proposalBytes = readFileSync(values.proposals);
  const inventoryBytes = readFileSync(values.inventory);
  const reviewBytes = readFileSync(values.review);
  const {releases}: CandidateProposals = JSON.parse(proposalBytes.toString());
  const record: ReviewRecord = JSON.parse(reviewBytes.toString());
  assert(record.decision === "approved" && Object.keys(record.manifestSha256ByScope ?? {}).length === 16, "Approved release review is required");
  for (const {scope, manifestSha256} of releases) {
    assert.equal(record.manifestSha256ByScope[`${scope.destination}/${scope.learning}/${scope.ui}`], manifestSha256,
      "Review must cover each exact scoped manifest");
  }
  const batch = {releases, review: {artifactSha256: sha256(reviewBytes), reviewer: record.reviewer, reviewedAt: record.reviewedAt}};
  const {rows}: {rows: {destination: string; wordId: string}[]} = JSON.parse(inventoryBytes.toString());
  const inventory = new Map((["australia", "japan"] as const).map(destination =>
    [destination, [...new Set(rows.filter(row => row.destination === destination).map(row => row.wordId))]]));
  const database = databaseHostFingerprint(process.env.DATABASE_URL);
  const planDigest = explicitPolicyDigest({
    database, proposals: sha256(proposalBytes), inventory: sha256(inventoryBytes), review: batch.review.artifactSha256,
  });
  if (values.apply) assert.equal(values["confirm-plan"], planDigest, "Database target or one of the publish inputs changed");
  const sql = getSql();
  assert(sql, "Catalogue database is unavailable");
  try {
    const checked = await publishScopedReleaseBatch(sql, batch, inventory, "check");
    const media = mediaForBatch(batch);
    if (!values.apply) {
      console.log(JSON.stringify({status: "database-preflight-passed", database, planDigest, media: media.length, checked}, null, 2));
      return;
    }
    await verifyAllRemoteObjects({async fetch(url) {
      const response = await fetch(url, {cache: "no-store", redirect: "error", signal: AbortSignal.timeout(20_000)});
      assert.equal(response.status, 200, `${url}: release media HTTP status`);
      return {status: response.status, contentType: response.headers.get("content-type"), bytes: Buffer.from(await response.arrayBuffer())};
    }}, media);
    const applied = await publishScopedReleaseBatch(sql, batch, inventory, "apply");
    console.log(JSON.stringify({status: "scoped-release-published", database, planDigest, verifiedMedia: media.length, applied}, null, 2));
  } finally {
    await sql.end();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
