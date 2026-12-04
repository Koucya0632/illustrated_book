import assert from "node:assert/strict";
import test from "node:test";
import { putPublicObject } from "../lib/storage/public-writer";
import { prepareReleasePlan, writePublishPlan } from "../lib/catalogue/publish/prepare";
import { digest, planContent, sha256, verifyPreparedPlan } from "../lib/catalogue/publish/plan";
import { loadSharedPlan } from "../lib/catalogue/publish/publication-scope";
import { buildStorageObjects } from "../lib/catalogue/publish/storage";
import { writeChubu01MediaVersion } from "../lib/catalogue/publish/chubu01-maintenance";
import {
  CHUBU01,
  CHUBU01_MEDIA_DIRECTORY,
  chubu01AudioPath,
  chubu01ImagePath,
  isChubu01MediaPath,
  selectCatalogueAudioMaintenance,
} from "../lib/storage/chubu01-media";
import { buildReleaseFixture, FIXTURE_ASSET_BASE, hasFfmpeg, memoryStorage } from "./helpers/release-fixture";

test("Chubu 01 prepares and verifies protected paths while release admission stays on hold", { skip: !hasFfmpeg() }, async () => {
  const root = process.cwd();
  const fixture = await buildReleaseFixture(root, CHUBU01);
  try {
    const plan = await prepareReleasePlan(fixture.descriptor, { root, storageTarget: { fingerprint: "fixture" } });
    assert.equal(verifyPreparedPlan(plan, Buffer.from(JSON.stringify(plan)), root).ids.size, 2);
    const ids = Object.fromEntries(fixture.entries.flatMap(({ id }, index) => [
      [`${id}:0`, String(1001 + index * 2)],
      [`${id}:1`, String(1002 + index * 2)],
    ]));
    const objects = buildStorageObjects(plan, ids);
    assert.equal(objects.length, 21);
    assert.ok(objects.every(({ storagePath }) => isChubu01MediaPath(storagePath)));
    assert.equal(objects.filter(({ storagePath }) => storagePath.includes("/headwords/")).length, 6);
    assert.equal(objects.filter(({ storagePath }) => /\/examples\/100[1-4]\//.test(storagePath)).length, 12);

    const changed = structuredClone(plan);
    changed.entries[0].headwordAudio[0].storagePath = "legacy/audio.mp3";
    changed.planDigest = digest(planContent(changed));
    assert.throws(() => verifyPreparedPlan(changed, Buffer.from(JSON.stringify(changed)), root), /protected release path/);

    const { file } = writePublishPlan(fixture.descriptor, plan, root);
    assert.throws(() => loadSharedPlan(file, root), /hard hold/);
  } finally {
    fixture.cleanup();
  }
});

test("bulk audio skips protected owners, and targeted Chubu updates select Japanese audio", () => {
  const jobs = [
    { wordId: "held-word", locale: "ja-JP" },
    { wordId: "held-word", locale: "en-US" },
    { wordId: "legacy-word", locale: "ja-JP" },
  ];
  const protectedWords = new Set(["held-word"]);
  assert.deepEqual(selectCatalogueAudioMaintenance(jobs, protectedWords, null), [jobs[2]]);
  assert.deepEqual(selectCatalogueAudioMaintenance(jobs, protectedWords, "held-word"), [jobs[0], jobs[2]]);
  assert.equal(isChubu01MediaPath("japan/travel-chubu-01-extra/image.webp"), false);
});

test("protected replacement uses verified create-only storage, handles repeats and fails before a write when retention is absent", async () => {
  process.env.NEXT_PUBLIC_ASSET_BASE_URL = FIXTURE_ASSET_BASE;
  const { storage, objects, state } = memoryStorage();
  const wrapped = {
    ...storage,
    async put(...args: Parameters<typeof storage.put>) {
      const [bucket, path] = args;
      if (objects.has(`${bucket}/${path}`)) {
        throw Object.assign(new Error("locked"), { name: "ObjectLockedByBucketPolicy", $metadata: { httpStatusCode: 409 } });
      }
      return storage.put(...args);
    },
  };
  const older = Buffer.from("initial image");
  const newer = Buffer.from("edited image");
  const initialPath = chubu01ImagePath("word", "kettle", sha256(older));
  const updatePath = chubu01ImagePath("word", "kettle", sha256(newer));
  assert.notEqual(initialPath, updatePath);
  await assert.rejects(
    putPublicObject("word-images", updatePath, newer, { contentType: "image/webp", upsert: true }),
    /requires the verified retention writer/,
  );
  await writeChubu01MediaVersion("word-images", initialPath, older, "image/webp", wrapped);
  await writeChubu01MediaVersion("word-images", updatePath, newer, "image/webp", wrapped);
  await writeChubu01MediaVersion("word-images", updatePath, newer, "image/webp", wrapped);
  assert.equal(objects.size, 2);
  assert.deepEqual(objects.get(`word-images/${initialPath}`)?.bytes, older);
  assert.deepEqual(objects.get(`word-images/${updatePath}`)?.bytes, newer);

  state.retention = false;
  const audio = Buffer.from("new audio");
  const examplePath = chubu01AudioPath("example", "1001", "ja-JP", sha256(audio));
  assert.ok(examplePath.startsWith(`${CHUBU01_MEDIA_DIRECTORY}examples/1001/ja-JP/`));
  await assert.rejects(writeChubu01MediaVersion("word-audio", examplePath, audio, "audio/mpeg", wrapped), /retention lost/);
  assert.equal(objects.size, 2);
});
