import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import postgres from "postgres";
import { prepareReleasePlan, writePublishPlan } from "../lib/catalogue/publish/prepare";
import type { ApplyManifest } from "../lib/catalogue/publish/publish";
import { digest, planContent } from "../lib/catalogue/publish/plan";
import { buildReleaseFixture, hasFfmpeg, memoryStorage } from "./helpers/release-fixture";
import { CATALOGUE_TABLES, migrateDdlFor } from "./helpers/migrate-ddl";

const databaseUrl = process.env.CREDIT_TEST_DATABASE_URL;
const root = path.resolve(new URL("..", import.meta.url).pathname);

const PUBLISHER_TABLES = new Set([...CATALOGUE_TABLES, "word_media", "word_example_media", "word_tags", "tags"]);

test("shared publisher against real PostgreSQL", { skip: !databaseUrl || !hasFfmpeg() }, async () => {
  const url = new URL(databaseUrl!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  assert.equal(url.pathname, "/tuji_credits_test");
  // Its own database: the publisher checks `public.*` tables by name.
  const name = `release_publisher_${randomUUID().slice(0, 8)}`;
  const admin = postgres(databaseUrl!, { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE DATABASE ${name}`);
  const own = new URL(databaseUrl!);
  own.pathname = `/${name}`;
  const sql = postgres(own.toString(), { max: 1, onnotice: () => {} });
  const lockSql = postgres(own.toString(), { max: 1, onnotice: () => {} });
  const fixture = await buildReleaseFixture(root);
  const require = createRequire(import.meta.url);
  const descriptorPath = require.resolve("../lib/catalogue/publish/descriptor");
  const descriptors = require(descriptorPath);
  // Register one fixture in this test process before loading the publisher.
  // The real admission checks still read the fixture candidate and compare every identity.
  require.cache[descriptorPath]!.exports = {
    ...descriptors,
    publishDescriptor(id: string) {
      return id === fixture.descriptor.release ? fixture.descriptor : descriptors.publishDescriptor(id);
    },
  };
  try {
    const { insertDraftContent, publishDraft, reserveExampleIds, rollbackDatabase } = await import("../lib/catalogue/publish/database");
    const { databaseHostFingerprint, publishRelease } = await import("../lib/catalogue/publish/publish");
    for (const statement of migrateDdlFor(PUBLISHER_TABLES)) await sql.unsafe(statement);
    // Tables outside the catalogue that only count references to the release.
    await sql.unsafe(`
      CREATE TABLE user_cards (card_id BIGINT);
      CREATE TABLE user_favorites (word_id TEXT);
      CREATE TABLE user_learned (word_id TEXT);
      CREATE TABLE user_words (word_id TEXT);
      CREATE TABLE study_logs (word_id TEXT);
      CREATE TABLE study_reports (word_id TEXT);
      CREATE TABLE user_atlas_items (canonical_word_id TEXT);
      CREATE TABLE user_settings (study_category TEXT, study_categories TEXT);
    `);

    const hostFingerprint = databaseHostFingerprint(own.toString());
    const target = { hostFingerprint, storageBackend: "r2" as const, storageFingerprint: "fixture-store" };
    const plan = await prepareReleasePlan(fixture.descriptor, {
      root,
      storageTarget: { backend: "r2", fingerprint: "fixture-store" },
      database: { sql, hostFingerprint },
    });
    assert.equal(plan.databasePreflight.readyForGuardedApply, true);
    const { file: planFile } = writePublishPlan(fixture.descriptor, plan, root);
    const { storage, objects, state } = memoryStorage();
    const lines: string[] = [];
    const deps = { sql, lockSql, storage, target, root, log: (line: string) => lines.push(line) };
    const confirmed = { confirmHost: hostFingerprint, confirmStorage: "fixture-store" };
    const ids = fixture.entries.map(({ id }) => id);
    const count = async (query: string) => (await sql.unsafe(query))[0].n as number;
    const words = () => count(`SELECT count(*)::int AS n FROM words WHERE category = '${plan.series}'`);

    await assert.rejects(reserveExampleIds(sql, plan), /requires a verified shared publish plan/);
    await assert.rejects(rollbackDatabase(sql, plan, {} as ApplyManifest), /requires a verified shared publish plan/);
    await sql.begin(async (tx) => {
      await assert.rejects(insertDraftContent(tx, plan, {}), /requires a verified shared publish plan/);
      await assert.rejects(publishDraft(tx, plan, {} as ApplyManifest), /requires a verified shared publish plan/);
    });

    const changed = path.join(path.dirname(planFile), "changed-plan.json");
    const mutations = [
      (candidate: typeof plan) => { candidate.entries[0].word.id = "shopping-arcade"; },
      (candidate: typeof plan) => { candidate.entries[0].word.id = "future-unregistered-word"; },
      (candidate: typeof plan) => { candidate.entries[0].examples[0].ja = "変更しました。"; },
      (candidate: typeof plan) => {
        candidate.series = candidate.category.id = "outdoor-activities";
        for (const { word } of candidate.entries) word.category = candidate.series;
      },
      (candidate: typeof plan) => { candidate.release = "reclassified-2026-12"; },
      (candidate: typeof plan) => { candidate.mode = "mixed"; },
      (candidate: typeof plan) => { candidate.mode = "ja-only"; },
      (candidate: typeof plan) => { candidate.immutableNamespace = "japan-immutable-v1"; },
      (candidate: typeof plan) => { candidate.sources.candidates.file = candidate.sources.spans.file; },
    ];
    for (const mutate of mutations) {
      const candidate = structuredClone(plan);
      mutate(candidate);
      candidate.planDigest = digest(planContent(candidate));
      fs.writeFileSync(changed, JSON.stringify(candidate));
      for (const request of [
        { mode: "dry-run" },
        { mode: "apply", ...confirmed },
        { mode: "apply", ...confirmed, resume: "nonexistent-manifest.json" },
        { mode: "rollback", ...confirmed, manifest: "nonexistent-manifest.json" },
      ] as const) {
        await assert.rejects(publishRelease(changed, request, deps), /publisher hard hold/);
      }
    }
    assert.equal(await words(), 0);
    assert.equal(objects.size, 0);
    assert.equal(fs.readdirSync(path.dirname(planFile)).some((file) => file.startsWith("apply-manifest-")), false);

    // Dry run writes nothing and prints what an apply must confirm.
    const dry = await publishRelease(planFile, { mode: "dry-run" }, deps);
    assert.equal(dry.status, "dry-run");
    assert.equal(await words(), 0);
    assert.equal(objects.size, 0);
    assert.ok(lines.some((line) => line.includes(`--confirm-host ${hostFingerprint}`)));

    await assert.rejects(publishRelease(planFile, { mode: "apply" }, deps), /write refused: pass --confirm-host/);
    await assert.rejects(
      publishRelease(planFile, { mode: "apply", confirmHost: hostFingerprint, confirmStorage: "elsewhere" }, deps),
      /write refused: pass --confirm-storage/,
    );

    // A different connection holding the journal lock blocks every write mode.
    const competing = await lockSql.reserve();
    try {
      await competing`SELECT pg_advisory_lock(hashtext('tuji-release-journal'), hashtext(${plan.series}))`;
      const otherLock = postgres(own.toString(), { max: 1 });
      try {
        await assert.rejects(
          publishRelease(planFile, { mode: "apply", ...confirmed }, { ...deps, lockSql: otherLock }),
          /locked by another publisher/,
        );
      } finally {
        await otherLock.end();
      }
      assert.equal(await words(), 0);
      assert.equal(objects.size, 0);
    } finally {
      await competing`SELECT pg_advisory_unlock(hashtext('tuji-release-journal'), hashtext(${plan.series}))`;
      competing.release();
    }

    // Storage fails part way: nothing reaches the database, the journal remembers.
    state.failAfterPuts = 5;
    await assert.rejects(
      publishRelease(planFile, { mode: "apply", ...confirmed }, deps),
      /simulated Storage outage; recovery manifest: .*apply-manifest-.*\.json/,
    );
    assert.equal(await words(), 0);
    assert.equal(objects.size, 5);
    const manifests = fs.readdirSync(path.dirname(planFile)).filter((f) => f.startsWith("apply-manifest-"));
    assert.equal(manifests.length, 1);
    const manifestFile = path.join(path.dirname(planFile), manifests[0]);
    const failed = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as ApplyManifest;
    assert.equal(failed.status, "failed");
    const reserved = failed.resolvedExampleIds;
    assert.equal(Object.keys(reserved).length, 4);

    // Terminate the real PostgreSQL lock session just before the next journal write.
    let journalBeforeLoss: Buffer | undefined;
    const interruptedStorage = {
      ...storage,
      async list(bucket: Parameters<typeof storage.list>[0]) {
        if (bucket === "word-images") {
          journalBeforeLoss = fs.readFileSync(manifestFile);
          const [backend] = await sql`SELECT pid FROM pg_locks
            WHERE locktype='advisory' AND granted AND objsubid=2
              AND classid=(hashtext('tuji-release-journal')::bigint & 4294967295)::oid
              AND objid=(hashtext(${plan.series})::bigint & 4294967295)::oid`;
          const [killed] = await sql`SELECT pg_terminate_backend(${backend.pid}, 5000) AS terminated`;
          assert.equal(killed.terminated, true);
        }
        return storage.list(bucket);
      },
    };
    await assert.rejects(
      publishRelease(planFile, { mode: "apply", ...confirmed, resume: manifestFile }, { ...deps, storage: interruptedStorage }),
      /lock was lost|CONNECTION_CLOSED|terminating connection/,
    );
    assert.ok(journalBeforeLoss);
    assert.deepEqual(fs.readFileSync(manifestFile), journalBeforeLoss);
    assert.equal(await words(), 0);
    assert.equal(objects.size, 5);

    // The transaction must roll back if the last retention check loses coverage.
    state.failAfterPuts = Infinity;
    let retentionChecks = 0;
    const changedRetentionStorage = {
      ...storage,
      async assertRetention() {
        if (++retentionChecks === 3) throw new Error("simulated R2 retention lost inside transaction");
      },
    };
    await assert.rejects(
      publishRelease(planFile, { mode: "apply", ...confirmed, resume: manifestFile },
        { ...deps, storage: changedRetentionStorage }),
      /simulated R2 retention lost inside transaction/,
    );
    assert.equal(await words(), 0);
    assert.equal(retentionChecks, 3);

    // A fresh apply must resume the unfinished journal instead.
    state.failAfterPuts = Infinity;
    await assert.rejects(publishRelease(planFile, { mode: "apply", ...confirmed }, deps), /unfinished publication exists/);
    const resumed = await publishRelease(planFile, { mode: "apply", ...confirmed, resume: manifestFile }, deps);
    assert.equal(resumed.status, "applied");
    const applied = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as ApplyManifest;
    assert.deepEqual(applied.resolvedExampleIds, reserved, "resume keeps the example ids it reserved");
    assert.equal(objects.size, 21);
    assert.equal(applied.storageObjects.filter(({ uploadedByRun }) => uploadedByRun).length, 21);

    const [published] = await sql`
      SELECT count(*)::int AS n FROM words WHERE id = ANY(${ids}) AND status = 'published'
    `;
    assert.equal(published.n, 2);
    assert.equal(await count(`SELECT count(*)::int AS n FROM categories WHERE id = '${plan.series}'`), 1);
    assert.equal(await count(`SELECT count(*)::int AS n FROM cards WHERE word_id LIKE '${plan.series}-%'`), 4);
    assert.equal(await count(`SELECT count(*)::int AS n FROM word_media WHERE word_id LIKE '${plan.series}-%'`), 2 + 6);
    assert.equal(await count(`
      SELECT count(*)::int AS n FROM word_example_media m
      JOIN word_examples e ON e.id = m.example_id WHERE e.word_id LIKE '${plan.series}-%'`), 12);
    assert.equal(await count(`SELECT count(*)::int AS n FROM sentence_span_glosses WHERE gloss LIKE '%${plan.series.slice(-6)}'`), 4);

    await assert.rejects(publishRelease(planFile, { mode: "apply", ...confirmed }, deps), /already published/);

    // Simulate a crash after SQL commit and before the terminal journal write.
    const pending = { ...applied, status: "uploaded", appliedAt: undefined };
    fs.writeFileSync(manifestFile, JSON.stringify(pending));
    const object = applied.storageObjects[0];
    const key = `${object.bucket}/${object.storagePath}`;
    const original = objects.get(key)!;
    objects.set(key, { ...original, bytes: Buffer.from("corrupt fixture object") });
    await assert.rejects(
      publishRelease(planFile, { mode: "apply", ...confirmed, resume: manifestFile }, deps),
      /remote bytes do not match/,
    );
    objects.set(key, original);
    const recovered = await publishRelease(planFile, { mode: "apply", ...confirmed, resume: manifestFile }, deps);
    assert.equal(recovered.status, "applied");
    assert.equal(await words(), 2);
    assert.equal(objects.size, 21);

    // Rollback needs the same confirmation and refuses concurrent user data.
    await assert.rejects(
      publishRelease(planFile, { mode: "rollback", manifest: manifestFile }, deps),
      /write refused/,
    );
    await sql`INSERT INTO user_favorites VALUES (${ids[0]})`;
    await assert.rejects(
      publishRelease(planFile, { mode: "rollback", manifest: manifestFile, ...confirmed }, deps),
      /user-data references exist/,
    );
    assert.equal(await words(), 2);
    await sql`DELETE FROM user_favorites WHERE word_id = ${ids[0]}`;
    const rolled = await publishRelease(planFile, { mode: "rollback", manifest: manifestFile, ...confirmed }, deps);
    assert.equal(rolled.status, "rolled-back-storage-retained");
    assert.equal(await words(), 0);
    assert.equal(await count(`SELECT count(*)::int AS n FROM categories WHERE id = '${plan.series}'`), 0);
    assert.equal(await count(`SELECT count(*)::int AS n FROM word_examples WHERE word_id LIKE '${plan.series}-%'`), 0);
    assert.equal(await count(`SELECT count(*)::int AS n FROM sentence_span_glosses WHERE gloss LIKE '%${plan.series.slice(-6)}'`), 0);
    assert.equal(objects.size, 21, "content-addressed objects are retained");

    // A reviewed input edited after planning stops every later run.
    fs.appendFileSync(path.join(root, fixture.descriptor.files.spans), "\n");
    await assert.rejects(publishRelease(planFile, { mode: "dry-run" }, deps), /reviewed source changed after planning/);
  } finally {
    require.cache[descriptorPath]!.exports = descriptors;
    fixture.cleanup();
    await Promise.all([sql.end(), lockSql.end()]);
    await admin.unsafe(`DROP DATABASE ${name}`);
    await admin.end();
  }
});
