// Shared publisher for a registered release that opens a new topic
// (lib/catalogue/releases.ts, `sharedPublisher: true`). See docs/releases/README.md.
//
// Default mode is a SELECT-only dry run:
//   npm run release:publish -- --release <id>
//
// Production writes require --apply plus the database and physical Storage
// fingerprints the dry run printed:
//   npm run release:publish -- --release <id> --apply \
//     --confirm-host <database-fingerprint> --confirm-storage <storage-fingerprint>
//
// Continue an interrupted apply, or roll one back (compare-and-swap guarded):
//   ... --apply --resume <apply-manifest.json> --confirm-host … --confirm-storage …
//   ... --rollback <apply-manifest.json> --confirm-host … --confirm-storage …

import path from "node:path";
import postgres from "postgres";
import { dbSsl } from "../lib/db-ssl";
import { publishDescriptor } from "../lib/catalogue/publish/descriptor";
import {
  databaseHostFingerprint,
  publishRelease,
  type PublishRequest,
} from "../lib/catalogue/publish/publish";
import { storageTarget, liveStoragePort } from "../lib/catalogue/publish/storage";
import { verifyJapanRetentionScope } from "../lib/catalogue/publish/r2-storage";
import { isJapanTravelRelease } from "../lib/catalogue/japan-releases";
import { CHUBU01 } from "../lib/storage/chubu01-media";
import { chubu01DatabaseUrl } from "../lib/catalogue/publish/chubu01-publication";

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  if (index < 0) return null;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  return value;
}

async function main() {
  const release = argument("--release");
  if (!release) throw new Error("--release <id> is required");
  const apply = process.argv.includes("--apply");
  const rollbackFile = argument("--rollback");
  const resumeFile = argument("--resume");
  if (rollbackFile && (apply || resumeFile)) throw new Error("do not combine --rollback with --apply or --resume");
  if (resumeFile && !apply) throw new Error("--resume requires --apply");

  const chubu = release === CHUBU01;
  const japan = chubu || isJapanTravelRelease(release);
  const descriptor = japan ? null : publishDescriptor(release);
  const planArg = argument("--plan");
  if (!planArg && japan) throw new Error("Japan travel publication requires --plan <prepared-plan.json>");
  const workspace = japan ? argument("--workspace") : null;
  if (japan && !workspace) throw new Error("Japan travel publication requires --workspace <Tuji-workspace>");
  const root = path.resolve(workspace ?? process.cwd());
  const planFile = planArg ? path.resolve(planArg) : path.join(root, descriptor?.prepDirectory ?? `output/${release}-publication`, "publish-plan.json");
  const databaseUrl = japan ? chubu01DatabaseUrl(process.env) : process.env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("missing DATABASE_URL");
  const storageEnv = { ...process.env };
  const target = storageTarget(storageEnv);
  const confirmHost = argument("--confirm-host");
  const confirmStorage = argument("--confirm-storage");
  const request: PublishRequest = rollbackFile
    ? { mode: "rollback", manifest: rollbackFile, confirmHost, confirmStorage }
    : apply
      ? { mode: "apply", confirmHost, confirmStorage, resume: resumeFile }
      : { mode: "dry-run" };

  const sql = postgres(databaseUrl, { ssl: dbSsl(databaseUrl), prepare: false, max: 1 });
  const lockSql = request.mode === "dry-run" ? undefined : postgres(databaseUrl, {
    ssl: dbSsl(databaseUrl), prepare: false, max: 1, idle_timeout: 0, max_lifetime: null,
  });
  try {
    await publishRelease(planFile, request, {
      sql,
      lockSql,
      storage: liveStoragePort(storageEnv),
      root,
      expectedRelease: release,
      verifyRetentionScope: release === CHUBU01 || isJapanTravelRelease(release)
        ? () => verifyJapanRetentionScope(storageEnv, release) : undefined,
      target: {
        hostFingerprint: databaseHostFingerprint(databaseUrl),
        storageBackend: target.backend,
        storageFingerprint: target.fingerprint,
      },
    });
  } finally {
    await Promise.all([sql.end(), lockSql?.end()]);
  }
}

main().catch((error) => {
  console.error("[release:publish] failed:", error);
  process.exitCode = 1;
});
