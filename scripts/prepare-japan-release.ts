import fs from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { dbSsl } from "../lib/db-ssl";
import { isJapanTravelRelease, previouslyPublishedJapanWordIds } from "../lib/catalogue/japan-releases";
import { chubu01DatabaseUrl } from "../lib/catalogue/publish/chubu01-publication";
import { inspectDatabase, snapshotJapanCategories, snapshotJapanDependencies } from "../lib/catalogue/publish/database";
import { japanPublicationCategories, prepareJapanPublication } from "../lib/catalogue/publish/japan-publication";
import { databaseHostFingerprint } from "../lib/catalogue/publish/publish";
import { verifyJapanRetentionScope } from "../lib/catalogue/publish/r2-storage";
import { storageTarget } from "../lib/catalogue/publish/storage";

async function main() {
  const [, , release, workspace, ...extra] = process.argv;
  if (!release || !isJapanTravelRelease(release) || !workspace || extra.length) {
    throw new Error("usage: prepare-japan-release.ts <registered-release> <Tuji-workspace>");
  }
  const root = fs.realpathSync(workspace);
  const codeRoot = path.resolve(__dirname, "..");
  const categories = japanPublicationCategories(codeRoot, release);
  const databaseUrl = chubu01DatabaseUrl(process.env);
  const target = storageTarget();
  if (target.backend !== "r2" || target.bucket !== "tuji-assets" || target.publicBase !== "https://img.nexflow.team") {
    throw new Error("Japan travel preparation requires the official Tuji R2 target");
  }
  await verifyJapanRetentionScope(process.env, release);
  const sql = postgres(databaseUrl, { ssl: dbSsl(databaseUrl), prepare: false, max: 1 });
  try {
    const plan = await sql.begin("isolation level repeatable read read only", async tx => {
      const transaction = tx as unknown as typeof sql;
      const snapshot = await snapshotJapanCategories(transaction, categories);
      const reused = await snapshotJapanDependencies(transaction, previouslyPublishedJapanWordIds(release));
      const candidate = await prepareJapanPublication(codeRoot, root, release, snapshot,
        databaseHostFingerprint(databaseUrl), target.fingerprint, reused);
      const preflight = await inspectDatabase(transaction, candidate);
      if (!preflight.newSeries || !preflight.writeReady) {
        throw new Error(JSON.stringify({
          wordIds: preflight.words.map(word => word.id), headwordConflicts: preflight.headwordConflicts,
          japaneseConflicts: preflight.japaneseConflicts, spanCollisions: preflight.spanCollisions,
          missingTables: preflight.missingTables, categoryMatches: preflight.categoryMatches,
          categoryTranslationMatches: preflight.categoryTranslationMatches, reusedMatches: preflight.reusedMatches,
        }));
      }
      return candidate;
    });
    const directory = path.join(root, "output", `${release}-publication`);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, `publish-plan-${plan.planDigest}.json`);
    if (fs.existsSync(file)) {
      const prior = JSON.parse(fs.readFileSync(file, "utf8"));
      if (JSON.stringify(prior) !== JSON.stringify(plan)) throw new Error("existing plan differs; preserve it for recovery");
    } else {
      fs.writeFileSync(file, JSON.stringify(plan, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    }
    console.log(JSON.stringify({ file, planDigest: plan.planDigest, summary: plan.summary }));
  } finally {
    await sql.end();
  }
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
