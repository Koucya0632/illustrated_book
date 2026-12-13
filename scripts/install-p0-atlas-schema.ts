import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { getSql } from "../lib/db";
import { sha256 } from "../lib/catalogue/publish/plan";
import { databaseHostFingerprint } from "../lib/catalogue/publish/publish";
import { installScopedAtlasSchema, readScopedAtlasSchemaBundle } from "../lib/scoped-atlas-schema-install";

async function main() {
  const {values} = parseArgs({options: {apply: {type:"boolean"}, "confirm-plan": {type:"string"}}});
  assert(Boolean(values.apply) === Boolean(values["confirm-plan"]), "--apply and --confirm-plan are required together");
  assert(process.env.DATABASE_URL, "DATABASE_URL is required");
  const {statements,digests} = readScopedAtlasSchemaBundle();
  const database = databaseHostFingerprint(process.env.DATABASE_URL);
  const planDigest = sha256(JSON.stringify({database, files:digests}));
  if (values.apply) assert.equal(values["confirm-plan"], planDigest, "Database target or schema bundle changed");
  const sql = getSql();
  assert(sql, "Catalogue database is unavailable");
  try {
    const schema = await installScopedAtlasSchema(sql, statements, values.apply ? "apply" : "check");
    console.log(JSON.stringify({database, planDigest, ...schema}, null, 2));
  } finally {
    await sql.end();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
