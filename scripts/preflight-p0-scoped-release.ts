/** Run with the approved-input JSON and an independently compiled P0 inventory. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { getSql } from "../lib/db";
import { preflightScopedRelease, type ScopedReleaseProposal } from "../lib/catalogue/publish/scoped-release-preflight";

async function main() {
  const [releaseFile, requiredFile] = process.argv.slice(2);
  assert(releaseFile && requiredFile && process.argv.length===4,"Both release proposals and the independent P0 inventory are required");
  const proposals: ScopedReleaseProposal[] = JSON.parse(readFileSync(releaseFile,"utf8")).releases;
  const required: {destination:string;wordId:string}[] = JSON.parse(readFileSync(requiredFile,"utf8")).rows;
  assert(Array.isArray(proposals) && proposals.length===16,"Supply both destinations, both learning directions and all four UI languages");
  assert(Array.isArray(required) && required.length===494,"Expected the complete seven-topic P0 inventory");
  const expected = new Set(
    ["australia","japan"].flatMap(destination=>["zh-en","zh-ja"].flatMap(learning=>
      ["zh-Hant","zh-Hans","en","ja"].map(ui=>[destination,learning,ui].join("/")))),
  );
  const groups = new Map(["australia","japan"].map(destination=>[
    destination,[...new Set(required.filter(row=>row.destination===destination).map(row=>row.wordId))],
  ]));
  assert.equal(groups.get("australia")?.length,139);
  assert.equal(groups.get("japan")?.length,108);
  for (const {scope} of proposals) {
    assert(expected.delete([scope.destination,scope.learning,scope.ui].join("/")),"Invalid or duplicate release scope");
  }
  assert.equal(expected.size,0);
  const sql = getSql();
  if (!sql) throw Error("Catalogue database is unavailable");
  try {
    const results = [];
    for (const proposal of proposals) {
      results.push(await preflightScopedRelease(sql,proposal,groups.get(proposal.scope.destination)!));
    }
    console.log(JSON.stringify({status:"structural-preflight-passed",results},null,2));
  } finally {
    await sql.end();
  }
}
main().catch(error=>{
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode=1;
});
