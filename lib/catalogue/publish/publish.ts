// The shared publisher for a release that opens a new topic.
//
//   dry run   SELECT-only preflight; prints the fingerprints an apply must echo
//   apply     journal → reserve example ids → stage Storage → verify every
//             remote byte → insert drafts and publish in ONE transaction
//   resume    continue an interrupted apply from its journal
//   rollback  compare-and-swap guarded delete; Storage objects are retained
//
// The CLI (scripts/publish-release.ts) supplies the database, Storage and the
// target fingerprints; tests supply a throwaway Postgres and in-memory Storage.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import postgres from "postgres";
import {
  assertRowSet,
  assertStoredContentMatchesPlan,
  inspectDatabase,
  insertDraftContent,
  publishDraft,
  reserveExampleIds,
  resolveDraftExampleIds,
  rollbackDatabase,
} from "./database";
import { withPublishJournalLock } from "./journal-lock";
import { loadSharedPlan } from "./publication-scope";
import { sameValue, sha256 } from "./plan";
import { isChubu01Publication } from "./chubu01-publication";
import { isJapanPublication } from "./japan-publication";
import { CHUGOKU_DEPENDENCIES } from "../japan-releases";
import {
  buildStorageObjects,
  stageStorage,
  verifyAllRemoteObjects,
  verifyRemoteObject,
  type StorageObjectPlan,
  type StoragePort,
} from "./storage";

type Sql = ReturnType<typeof postgres>;
type Json = Record<string, unknown>;

export interface ApplyManifest {
  schemaVersion: 1;
  series: string;
  status:
    | "prepared"
    | "ids-reserved"
    | "draft-inserted"
    | "uploading"
    | "uploaded"
    | "applied"
    | "rolling-back"
    | "rollback-failed"
    | "rolled-back"
    | "rolled-back-storage-retained"
    | "abandoned-storage-retained"
    | "failed";
  createdAt: string;
  updatedAt: string;
  databaseHostFingerprint: string;
  storageBackend: "r2" | "supabase";
  storageTargetFingerprint: string;
  planFile: string;
  planSha256: string;
  categoryExistedBefore: boolean;
  categoryBefore: Json | null;
  resolvedExampleIds: Record<string, string>;
  storageObjects: StorageObjectPlan[];
  failure?: string;
  appliedAt?: string;
  rolledBackAt?: string;
  abandonedAt?: string;
  abandonedStorage?: { present: number; absent: number };
}

/** Which database and Storage this run is pointed at. */
export type PublishTarget = {
  hostFingerprint: string;
  storageBackend: "r2" | "supabase";
  storageFingerprint: string;
};

export type PublishRequest =
  | { mode: "dry-run" }
  | { mode: "apply"; confirmHost?: string | null; confirmStorage?: string | null; resume?: string | null }
  | { mode: "rollback"; manifest: string; confirmHost?: string | null; confirmStorage?: string | null };

export type PublishDeps = {
  sql: Sql;
  /** Dedicated connection for the session-level publication lock. */
  lockSql?: Sql;
  storage: StoragePort;
  target: PublishTarget;
  /** Repository root every plan path is relative to. */
  root: string;
  expectedRelease?: string;
  verifyRetentionScope?: () => Promise<unknown>;
  log?: (line: string) => void;
};

export type PublishOutcome = {
  mode: PublishRequest["mode"];
  status: "dry-run" | ApplyManifest["status"];
  manifestFile: string | null;
  preflight: Json | null;
};

/** Identifies the logical database without persisting credentials. Hostname
 * alone is not enough when several databases or users share one server. */
export function databaseHostFingerprint(databaseUrl: string): string {
  const parsed = new URL(databaseUrl);
  return sha256(
    `${parsed.protocol}//${parsed.username}@${parsed.hostname}:${parsed.port}/${parsed.pathname.replace(/^\//, "")}`,
  ).slice(0, 12);
}

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

export function writeApplyManifest(file: string, manifest: ApplyManifest) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(manifest, null, 2)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
    const directory = fs.openSync(path.dirname(file), "r");
    try {
      fs.fsyncSync(directory);
    } finally {
      fs.closeSync(directory);
    }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function assertWriteConfirmation(
  confirmHost: string | null | undefined,
  confirmStorage: string | null | undefined,
  hostFingerprint: string,
  storageFingerprint: string,
) {
  if (confirmHost !== hostFingerprint) {
    throw new Error(`write refused: pass --confirm-host ${hostFingerprint} from a fresh dry run`);
  }
  if (confirmStorage !== storageFingerprint) {
    throw new Error(`write refused: pass --confirm-storage ${storageFingerprint} from a fresh dry run`);
  }
}

/** Mutable upload flags can change on resume. Object identity cannot. */
export function assertManifestStoragePlan(
  recorded: readonly StorageObjectPlan[],
  expected: readonly StorageObjectPlan[],
) {
  const identity = ({ key, bucket, storagePath, url, localFile, bytes, contentSha256, mimeType }: StorageObjectPlan) =>
    ({ key, bucket, storagePath, url, localFile, bytes, contentSha256, mimeType });
  assertRowSet("manifest Storage plan", recorded.map(identity), expected.map(identity));
}

/** Load and verify against the catalogue and the code that will run it. */
export const loadPlan = loadSharedPlan;

export async function publishRelease(planFile: string, request: PublishRequest, deps: PublishDeps): Promise<PublishOutcome> {
  const admission = loadPlan(planFile, deps.root, deps.expectedRelease);
  if (admission.plan.databasePreflight?.databaseHostFingerprint !== deps.target.hostFingerprint ||
      admission.plan.storageTarget?.fingerprint !== deps.target.storageFingerprint) {
    throw new Error("publish plan targets differ from its reviewed database or physical Storage preflight");
  }
  if (isChubu01Publication(admission.plan) || isJapanPublication(admission.plan)) {
    if (deps.target.storageBackend !== "r2" || !deps.verifyRetentionScope) {
      throw new Error("Japan travel publication requires verified dedicated R2 retention");
    }
    if (request.mode !== "rollback") await deps.verifyRetentionScope();
  }
  if (request.mode === "dry-run") return executeRelease(planFile, request, deps, admission, async () => {});
  const { lockSql, sql } = deps;
  if (!lockSql || lockSql === sql || lockSql.options.max !== 1) {
    throw new Error("publisher requires a dedicated single-connection database lock client");
  }
  return withPublishJournalLock(lockSql, admission.plan.series, assertHeld =>
    executeRelease(planFile, request, deps, admission, assertHeld));
}

async function executeRelease(
  planFile: string,
  request: PublishRequest,
  deps: PublishDeps,
  { plan, planSha256, journalDirectory }: ReturnType<typeof loadPlan>,
  assertHeld: () => Promise<void>,
): Promise<PublishOutcome> {
  const { sql, storage, target, root } = deps;
  const relative = (file: string) => path.relative(root, file).split(path.sep).join("/");
  const log = (line: string) => (deps.log ?? console.log)(`[${plan.series}:publish] ${line}`);

  if (request.mode === "rollback") {
    const manifestFile = path.resolve(root, request.manifest);
    const manifest = readJson<ApplyManifest>(manifestFile);
    if (manifest.schemaVersion !== 1 || manifest.series !== plan.series) {
      throw new Error(`invalid ${plan.series} recovery manifest`);
    }
    if (manifest.databaseHostFingerprint !== target.hostFingerprint) {
      throw new Error("rollback manifest belongs to a different logical database");
    }
    assertWriteConfirmation(
      request.confirmHost, request.confirmStorage,
      manifest.databaseHostFingerprint, manifest.storageTargetFingerprint,
    );
    if (manifest.storageBackend !== target.storageBackend) {
      throw new Error("rollback refused: Storage backend differs from the apply manifest");
    }
    if (manifest.storageTargetFingerprint !== target.storageFingerprint) {
      throw new Error("rollback refused: physical Storage target differs from the apply manifest");
    }
    if (planSha256 !== manifest.planSha256) {
      throw new Error("rollback refused: publish plan digest changed");
    }
    if (isJapanPublication(plan) && plan.release === CHUGOKU_DEPENDENCIES) {
      // This is abandonment of an unfinished attempt, never a deletion of
      // published or draft words. Keep all immutable objects for audit.
      if (!["prepared", "ids-reserved", "uploading", "uploaded", "failed"].includes(manifest.status)) {
        throw new Error("rollback refused: cross-release dependencies are not fully tracked");
      }
      if (path.dirname(manifestFile) !== journalDirectory || !/^apply-manifest-.*\.json$/.test(path.basename(manifestFile)) ||
          manifest.planFile !== relative(planFile)) {
        throw new Error("abandon refused: manifest path or original plan differs");
      }
      const resolvedIds = Object.keys(manifest.resolvedExampleIds);
      if (manifest.storageObjects.length === 0) {
        if (resolvedIds.length !== 0) throw new Error("abandon refused: incomplete Storage journal");
      } else {
        const expectedOwners = plan.entries.flatMap((item: any) => item.examples.map((example: any) => example.ownerKey));
        const values = Object.values(manifest.resolvedExampleIds);
        if (!sameValue([...resolvedIds].sort(), expectedOwners.sort()) ||
            values.some(id => !/^[1-9][0-9]*$/.test(id)) || new Set(values).size !== values.length) {
          throw new Error("abandon refused: invalid example ID journal");
        }
        assertManifestStoragePlan(manifest.storageObjects, buildStorageObjects(plan, manifest.resolvedExampleIds));
      }
      await deps.verifyRetentionScope!();
      if (manifest.storageObjects.length && !storage.assertRetention) throw new Error("abandon refused: missing retention verification");
      if (manifest.storageObjects.length) await storage.assertRetention!(manifest.storageObjects);
      const byBucket = new Map([
        ["word-images", new Set(await storage.list("word-images"))],
        ["word-audio", new Set(await storage.list("word-audio"))],
      ]);
      let present = 0;
      for (const object of manifest.storageObjects) {
        if (![object.existedBefore, object.uploadedByRun, object.uploadIntent, object.verified].every(value => typeof value === "boolean") ||
            (object.uploadedByRun && !object.uploadIntent)) throw new Error("abandon refused: invalid Storage journal flags");
        const exists = byBucket.get(object.bucket)?.has(object.storagePath);
        if (exists) { await verifyRemoteObject(storage, object); present++; }
        else if (object.existedBefore || object.uploadedByRun || object.verified) {
          throw new Error("abandon refused: recorded Storage object is missing");
        } else if (object.uploadIntent) {
          // An interrupted create may have succeeded despite a failed writer
          // response. Require the public read to agree it is absent too.
          const probe = await storage.fetch(object.url);
          if (probe.status !== 404) throw new Error("abandon refused: interrupted Storage intent has uncertain state");
        }
      }
      await assertHeld();
      await sql.begin(async tx => {
        await tx.unsafe("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
        await tx`SELECT pg_advisory_xact_lock(hashtext('tuji-release-publisher'), hashtext('japan-travel-catalogue'))`;
        await tx.unsafe("LOCK TABLE words IN SHARE ROW EXCLUSIVE MODE");
        const ids = plan.entries.map((item: any) => item.word.id);
        const [result] = await tx`SELECT count(*)::int AS count FROM words WHERE id = ANY(${ids})`;
        if (result.count !== 0) throw new Error("abandon refused: planned words exist in the database");
        await assertHeld();
      });
      manifest.status = "abandoned-storage-retained";
      manifest.abandonedAt = new Date().toISOString();
      manifest.updatedAt = manifest.abandonedAt;
      manifest.abandonedStorage = { present, absent: manifest.storageObjects.length - present };
      await assertHeld();
      writeApplyManifest(manifestFile, manifest);
      log(`abandoned unwritten publication; all ${present} present objects retained`);
      return { mode: "rollback", status: manifest.status, manifestFile, preflight: null };
    }
    if (![
      "draft-inserted", "uploading", "uploaded", "applied", "failed", "rolling-back", "rollback-failed",
    ].includes(manifest.status)) {
      throw new Error(`rollback refused from manifest status ${manifest.status}`);
    }
    const journal = async () => {
      await assertHeld();
      writeApplyManifest(manifestFile, manifest);
    };
    manifest.status = "rolling-back";
    manifest.updatedAt = new Date().toISOString();
    await journal();
    try {
      await rollbackDatabase(sql, plan, manifest);
      // Immutable content-addressed objects are intentionally retained. Their
      // manifest is the cleanup inventory; deleting here would require proving
      // cross-run ownership, which object stores cannot do atomically.
      manifest.status = "rolled-back-storage-retained";
      manifest.rolledBackAt = new Date().toISOString();
      manifest.updatedAt = manifest.rolledBackAt;
      await journal();
      log(
        `rolled back ${plan.entries.length} words; ` +
          `${manifest.storageObjects.filter(({ uploadedByRun }) => uploadedByRun).length} ` +
          `content-addressed Storage objects retained for separately audited cleanup`,
      );
      return { mode: "rollback", status: manifest.status, manifestFile, preflight: null };
    } catch (error) {
      manifest.status = "rollback-failed";
      manifest.failure = error instanceof Error ? error.message : String(error);
      manifest.updatedAt = new Date().toISOString();
      await journal();
      throw error;
    }
  }

  const preflight = await sql.begin("read only", (tx) => inspectDatabase(tx as unknown as Sql, plan));
  const summary = {
    mode: request.mode,
    databaseHostFingerprint: target.hostFingerprint,
    storageBackend: target.storageBackend,
    storageTargetFingerprint: target.storageFingerprint,
    words: plan.summary.words,
    examples: plan.summary.examples,
    storageObjects: plan.summary.storageObjects,
    missingTables: preflight.missingTables,
    candidateRows: preflight.words.length,
    candidateStates: Object.fromEntries(
      [...new Set(preflight.words.map((row) => String(row.status)))].map((status) => [
        status,
        preflight.words.filter((row) => row.status === status).length,
      ]),
    ),
    headwordConflicts: preflight.headwordConflicts.length,
    japaneseConflicts: preflight.japaneseConflicts.length,
    spanCollisions: preflight.spanCollisions.length,
    categoryExists: Boolean(preflight.category),
    categoryMatches: preflight.categoryMatches,
    categoryTranslationMatches: preflight.categoryTranslationMatches,
    reusedMatches: preflight.reusedMatches,
    writeReady: preflight.writeReady,
  };
  (deps.log ?? console.log)(JSON.stringify(summary, null, 2));
  if (!preflight.writeReady) throw new Error("database preflight failed");
  if (request.mode === "dry-run") {
    log(
      `dry run only; no Storage or database changes. ` +
        `A separately authorized apply must pass --apply ` +
        `--confirm-host ${target.hostFingerprint} ` +
        `--confirm-storage ${target.storageFingerprint}`,
    );
    return { mode: "dry-run", status: "dry-run", manifestFile: null, preflight: summary };
  }

  assertWriteConfirmation(request.confirmHost, request.confirmStorage, target.hostFingerprint, target.storageFingerprint);
  const resumeFile = request.resume ? path.resolve(root, request.resume) : null;
  const directory = journalDirectory;
  if (!resumeFile) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    // An interrupted Storage phase may leave no database rows. It must still
    // resume its original journal rather than reserve a second set of IDs.
    const unfinished = fs.readdirSync(directory)
      .filter((file) => /^apply-manifest-.*\.json$/.test(file))
      .find((file) => {
        const prior = readJson<ApplyManifest>(path.join(directory, file));
        return prior.series === plan.series &&
          prior.databaseHostFingerprint === target.hostFingerprint &&
          !["applied", "rolled-back", "rolled-back-storage-retained", "abandoned-storage-retained"].includes(prior.status);
      });
    if (unfinished) {
      throw new Error(`unfinished publication exists: resume ${relative(path.join(directory, unfinished))} with --resume`);
    }
  }
  if (preflight.alreadyPublished && !resumeFile) {
    throw new Error(`all ${plan.series} rows are already published; use the audit workflow instead`);
  }
  if (preflight.resumableDraft) {
    throw new Error(
      `committed ${plan.series} drafts are from an obsolete publisher flow; rollback them before continuing`,
    );
  }

  const prior = resumeFile ? readJson<ApplyManifest>(resumeFile) : null;
  if (prior && (prior.schemaVersion !== 1 || prior.series !== plan.series)) {
    throw new Error(`invalid ${plan.series} recovery manifest`);
  }
  const manifestFile = resumeFile ?? path.join(
    directory,
    `apply-manifest-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}.json`,
  );
  const manifest: ApplyManifest = prior ?? {
    schemaVersion: 1,
    series: plan.series,
    status: "prepared",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    databaseHostFingerprint: target.hostFingerprint,
    storageBackend: target.storageBackend,
    storageTargetFingerprint: target.storageFingerprint,
    planFile: relative(planFile),
    planSha256,
    categoryExistedBefore: isJapanPublication(plan) ? false : Boolean(preflight.category),
    categoryBefore: preflight.category,
    resolvedExampleIds: {},
    storageObjects: [],
  };
  const journal = async () => {
    await assertHeld();
    writeApplyManifest(manifestFile, manifest);
  };
  if (prior) {
    if (manifest.databaseHostFingerprint !== target.hostFingerprint) {
      throw new Error("resume manifest belongs to a different logical database");
    }
    if (manifest.storageBackend !== target.storageBackend) {
      throw new Error("resume refused: Storage backend differs from the apply manifest");
    }
    if (manifest.storageTargetFingerprint !== target.storageFingerprint) {
      throw new Error("resume refused: physical Storage target differs from the apply manifest");
    }
    if (manifest.planSha256 !== planSha256) {
      throw new Error("resume refused: publish plan digest changed");
    }
    if (!["prepared", "ids-reserved", "uploading", "uploaded", "failed"].includes(manifest.status)) {
      throw new Error(`resume refused from manifest status ${manifest.status}`);
    }
  } else {
    await journal();
  }
  try {
    if (preflight.newSeries && Object.keys(manifest.resolvedExampleIds).length === 0) {
      await assertHeld();
      manifest.resolvedExampleIds = await reserveExampleIds(sql, plan);
    } else if (preflight.alreadyPublished) {
      const resolved = await resolveDraftExampleIds(sql, plan);
      if (!sameValue(resolved, manifest.resolvedExampleIds)) {
        throw new Error("resume refused: stored example identity differs from the manifest");
      }
    }
    const expectedStorageObjects = buildStorageObjects(plan, manifest.resolvedExampleIds);
    if (manifest.storageObjects.length === 0) {
      manifest.storageObjects = expectedStorageObjects;
    } else {
      assertManifestStoragePlan(manifest.storageObjects, expectedStorageObjects);
    }
    const assertMediaRetention = async () => {
      if (target.storageBackend !== "r2") return;
      if (!storage.assertRetention) throw new Error("publisher requires verified R2 media retention");
      await storage.assertRetention(manifest.storageObjects);
      if (isJapanPublication(plan)) await deps.verifyRetentionScope!();
    };
    await assertMediaRetention();
    if (preflight.alreadyPublished) {
      await verifyAllRemoteObjects(storage, manifest.storageObjects);
      await sql.begin((tx) =>
        assertStoredContentMatchesPlan(tx, plan, manifest.resolvedExampleIds, manifest, "published"),
      );
      await assertMediaRetention();
      manifest.status = "applied";
      manifest.failure = undefined;
      manifest.appliedAt ??= new Date().toISOString();
      manifest.updatedAt = new Date().toISOString();
      await journal();
      log(`recovered completed publication; manifest: ${relative(manifestFile)}`);
      return { mode: "apply", status: manifest.status, manifestFile, preflight: summary };
    }
    manifest.status = "ids-reserved";
    manifest.failure = undefined;
    manifest.updatedAt = new Date().toISOString();
    await journal();
    await stageStorage(storage, root, manifest, journal, log);
    await assertMediaRetention();
    await verifyAllRemoteObjects(storage, manifest.storageObjects);
    await assertHeld();
    await sql.begin(async (tx) => {
      const [lock] = await tx`SELECT pg_try_advisory_xact_lock(hashtext('tuji-release-publisher'), hashtext(${plan.series})) AS held`;
      if (!lock.held) throw new Error("release is locked by another database transaction");
      if (isJapanPublication(plan)) {
        await tx`SELECT pg_advisory_xact_lock(hashtext('tuji-release-publisher'), hashtext('japan-travel-catalogue'))`;
        const currentPlan = loadPlan(planFile, root, deps.expectedRelease);
        if (currentPlan.planSha256 !== planSha256) throw new Error("reviewed Japan release plan changed during staging");
      }
      const current = await inspectDatabase(tx as unknown as Sql, plan);
      if (!current.newSeries || !current.writeReady ||
          !sameValue(current.category, manifest.categoryBefore)) {
        throw new Error("database before-state changed after Storage staging");
      }
      await insertDraftContent(tx, plan, manifest.resolvedExampleIds);
      await publishDraft(tx, plan, manifest);
      // Publication trusts the separate administrator who controls this rule.
      // This recheck detects drift but cannot fence that administrator at commit.
      await assertMediaRetention();
      await assertHeld();
    });
    manifest.status = "applied";
    manifest.appliedAt = new Date().toISOString();
    manifest.updatedAt = manifest.appliedAt;
    await journal();
    log(`published ${plan.summary.words} words; manifest: ${relative(manifestFile)}`);
    return { mode: "apply", status: manifest.status, manifestFile, preflight: summary };
  } catch (error) {
    manifest.status = "failed";
    manifest.failure = error instanceof Error ? error.message : String(error);
    manifest.updatedAt = new Date().toISOString();
    await journal();
    throw new Error(`${manifest.failure}; recovery manifest: ${relative(manifestFile)}`);
  }
}
