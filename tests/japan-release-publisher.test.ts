import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import postgres from "postgres";
import sharp from "sharp";
import registry from "../data/japan-travel-release-ids.json";
import { newJapanTravelWordIds, previouslyPublishedJapanWordIds, type JapanTravelRelease } from "../lib/catalogue/japan-releases";
import { isGuardedWord } from "../lib/catalogue/releases";
import { rollbackDatabase, snapshotJapanCategories, snapshotJapanDependencies } from "../lib/catalogue/publish/database";
import { prepareJapanPublication } from "../lib/catalogue/publish/japan-publication";
import { digest, sha256 } from "../lib/catalogue/publish/plan";
import { databaseHostFingerprint, loadPlan, publishRelease, type ApplyManifest } from "../lib/catalogue/publish/publish";
import { verifyJapanRetentionScope } from "../lib/catalogue/publish/r2-storage";
import { japanReleaseMediaDirectory } from "../lib/storage/japan-release-media";
import { FIXTURE_ASSET_BASE, memoryStorage } from "./helpers/release-fixture";
import { CATALOGUE_TABLES, migrateDdlFor } from "./helpers/migrate-ddl";

const codeRoot = path.resolve(new URL("..", import.meta.url).pathname);
const releases = Object.keys(registry) as JapanTravelRelease[];
const db = process.env.CREDIT_TEST_DATABASE_URL;

function writeJson(file: string, value: unknown) {
  fs.writeFileSync(file, JSON.stringify(value), { flag: "wx" });
}

async function reviewFixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tuji-japan-review-"));
  const finals = path.join(codeRoot, "data/japan-travel-releases");
  const finalized = new Map<string, Buffer>();
  const exists = fs.existsSync;
  const realpath = fs.realpathSync;
  const read = fs.readFileSync;
  // Supply fixture content at the normal checkout-owned path without touching
  // finalized release files, including when those files have been committed.
  t.mock.method(fs, "existsSync", (file: fs.PathLike) =>
    (typeof file === "string" && finalized.has(file)) || exists(file));
  t.mock.method(fs, "realpathSync", (file: fs.PathLike, options?: Parameters<typeof realpath>[1]) =>
    typeof file === "string" && finalized.has(file) ? file : realpath(file, options));
  t.mock.method(fs, "readFileSync", (file: fs.PathOrFileDescriptor, options?: Parameters<typeof read>[1]) =>
    typeof file === "string" && finalized.has(file) ? finalized.get(file)! : read(file, options));
  const previousBase = process.env.NEXT_PUBLIC_ASSET_BASE_URL;
  process.env.NEXT_PUBLIC_ASSET_BASE_URL = FIXTURE_ASSET_BASE;
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    if (previousBase === undefined) delete process.env.NEXT_PUBLIC_ASSET_BASE_URL;
    else process.env.NEXT_PUBLIC_ASSET_BASE_URL = previousBase;
  });
  const pin = (file: string, bytes: Buffer | string) => {
    fs.writeFileSync(path.join(root, file), bytes);
    return { file, sha256: sha256(bytes) };
  };
  const evidence = [pin("review.txt", "Synthetic review fixture")];
  const image = {
    ...pin("image.webp", await sharp({ create: { width: 8, height: 8, channels: 3, background: "#123456" } }).webp().toBuffer()),
    width: 8, height: 8, license: "Synthetic fixture", credit: null, rights: "approved",
  };
  const clip = pin("audio.mp3", "synthetic media for the publish transport fixture");
  const audio = (sourceText: string) => ({ ...clip, sourceText, voice: "fixture", model: "fixture", listening: "pass" });
  const gloss = { en: "item", ja: "もの", zh: "物品" };
  const outdoorActivities = {
    id: "outdoor-activities", name: "Outdoor Activities", nameZh: "戶外活動", nameJa: "アウトドア",
    emoji: "⛰️", color: "green", description: "戶外活動", descriptionEn: "Outdoor activities",
    descriptionJa: "アウトドア", image,
  };
  function finalize(release: JapanTravelRelease, includeOutdoor = false, mutate?: (entry: any) => void, mutateAll?: (entries: any[]) => void) {
    const file = path.join(finals, `${release}.json`);
    const entries = newJapanTravelWordIds(release).map((id, index) => {
      const ja = `試験${id}`;
      const examples = [0, 1].map(slot => {
        const token = `${id}-${slot}`;
        const ja = `語${token}を見る`;
        const en = `See ${token}`;
        return {
          en, ja, zh: `看${token}`, cefrLevel: "B1", audio: audio(ja),
          clickTranslations: {
            en: { spans: [{ text: "See ", gloss }, { text: token, gloss }] },
            ja: { spans: [{ text: `語${token}`, reading: "ご", gloss }, { text: "を見る", reading: "をみる", gloss }] },
          },
        };
      });
      return {
        word: {
          id, ja, en: `fixture ${id}`, zh: "測試", enDefinition: "Fixture", jaDefinition: "試験", zhExplanation: "測試",
          category: includeOutdoor && index % 2 === 0 ? "outdoor-activities" : index % 2 === 0 ? "fixture-live" : "fixture-second",
          partOfSpeech: "noun", ipa: null, cefrLevel: "A2", reading: "しけん", relatedWords: [],
          readingSegments: [{ text: ja, ruby: "しけん" }],
        },
        image, audio: audio(ja), examples,
      };
    });
    if (mutate) mutate(entries[0]);
    if (mutateAll) mutateAll(entries);
    finalized.set(file, Buffer.from(JSON.stringify({ release, evidence, entries, ...(includeOutdoor ? { outdoorActivities } : {}) })));
  }
  const writePlan = (release: JapanTravelRelease, plan: unknown, suffix = "") => {
    const file = path.join(root, `${release}${suffix}.json`);
    writeJson(file, plan);
    return file;
  };
  return { root, finalize, writePlan };
}

test("reviewed Japanese audio preserves explicitly unknown voice and model, without weakening checks", async t => {
  const fixture = await reviewFixture(t);
  const release = "travel-chugoku-01";
  const snapshot = { categories: [{ id: "fixture-live" }, { id: "fixture-second" }], translations: [] };
  const reused = previouslyPublishedJapanWordIds(release).map(id =>
    ({ id, word: id, category: "fixture-live", image_url: FIXTURE_ASSET_BASE, ja: id }));
  const prepare = () => prepareJapanPublication(codeRoot, fixture.root, release, snapshot, "database", "storage", reused);
  fixture.finalize(release, false, entry => { entry.audio.voice = null; entry.examples[0].audio.model = null; });
  const plan = await prepare();
  assert.equal(plan.entries[0].headwordAudio[0].voice, null);
  assert.equal(plan.entries[0].headwordAudio[0].model, "fixture");
  assert.equal(plan.entries[0].examples[0].audio[0].model, null);
  assert.equal(plan.entries[0].examples[0].audio[0].voice, "fixture");
  const oldPublisher = structuredClone(plan);
  oldPublisher.publisherSources["lib/catalogue/publish/japan-publication.ts"] = "0".repeat(64);
  const { planDigest: _oldDigest, ...oldContent } = oldPublisher;
  const oldPlan = fixture.writePlan(release, { ...oldContent, planDigest: digest(oldContent) }, "-old-publisher");
  assert.throws(() => loadPlan(oldPlan, fixture.root, release), /differs from finalized content or publisher source/);
  const invalid = [
    (e: any) => { delete e.audio.voice; },
    (e: any) => { delete e.audio.model; },
    (e: any) => { e.audio.voice = "  "; },
    (e: any) => { e.audio.model = 42; },
    (e: any) => { e.audio.listening = "pending"; },
    (e: any) => { e.audio.sourceText = "wrong"; },
    (e: any) => { e.audio.sha256 = "0".repeat(64); },
  ];
  for (const mutate of invalid) {
    fixture.finalize(release, false, mutate);
    await assert.rejects(prepare());
  }
});

test("only authorized Chugoku examples admit their respective tap limits", async t => {
  const fixture = await reviewFixture(t);
  const snapshot = { categories: [{ id: "fixture-live" }, { id: "fixture-second" }], translations: [] };
  const prepare = (release: JapanTravelRelease) => {
    const reused = previouslyPublishedJapanWordIds(release).map(id =>
      ({ id, word: id, category: "fixture-live", image_url: FIXTURE_ASSET_BASE, ja: id }));
    return prepareJapanPublication(codeRoot, fixture.root, release, snapshot, "database", "storage", reused);
  };
  const authorizedSentences: Record<string, string> = {
    "crane-bird": "We asked where we would be able to watch cranes and leave them undisturbed.",
    "camel": "We watched the camel stand up, then waited until it began walking before moving on.",
  };
  const addTaps = (entry: any, slot: number, language: "en" | "ja", count: number, sentenceOverride?: string) => {
    const sentence = sentenceOverride ?? Array.from({ length: count }, (_, i) => `字${i}`).join("");
    const parts = Array.from({ length: count }, (_, i) => sentence.slice(
      Math.floor(i * sentence.length / count), Math.floor((i + 1) * sentence.length / count),
    ));
    entry.examples[slot][language] = sentence;
    if (language === "ja") entry.examples[slot].audio.sourceText = sentence;
    entry.examples[slot].clickTranslations[language].spans = parts.map(text => ({
      text, ...(language === "ja" ? { reading: "じ" } : {}), gloss: { en: "word", ja: "語", zh: "詞" },
    }));
  };
  const release = "travel-chugoku-01";
  for (const id of ["crane-bird", "camel"]) {
    const maxTappable = id === "crane-bird" ? 10 : 9;
    for (const lang of ["en"] as const) {
      const sentence = authorizedSentences[id];
      fixture.finalize(release, false, undefined, entries => addTaps(entries.find(e => e.word.id === id), 1, lang, maxTappable, sentence));
      const plan = await prepare(release);
      const entry = plan.entries.find(e => e.word.id === id)!;
      assert.equal(entry.examples[1].spans[lang].filter(s => s.z).length, maxTappable);
      const file = fixture.writePlan(release, plan, `-${id}-${lang}`);
      assert.equal(loadPlan(file, fixture.root, release).plan.entries.find((e: { word: { id: string } }) => e.word.id === id)!.examples[1].spans[lang].filter((s: { z?: string }) => s.z).length, maxTappable);
      fixture.finalize(release, false, undefined, entries => addTaps(entries.find(e => e.word.id === id), 1, lang, maxTappable + 1, sentence));
      await assert.rejects(prepare(release), /tappable spans are incomplete/);
      fixture.finalize(release, false, undefined, entries => addTaps(entries.find(e => e.word.id === id), 1, lang, maxTappable, `${sentence} Changed.`));
      await assert.rejects(prepare(release), /tappable spans are incomplete/);
      fixture.finalize(release, false, undefined, entries => addTaps(entries.find(e => e.word.id === id), 0, lang, 9, sentence));
      await assert.rejects(prepare(release), /tappable spans are incomplete/);
    }
    fixture.finalize(release, false, undefined, entries => addTaps(entries.find(e => e.word.id === id), 1, "ja", 9));
    await assert.rejects(prepare(release), /tappable spans are incomplete/);
  }
  fixture.finalize(release, false, undefined, entries => {
    const entry = entries.find(e => e.word.id === "camel");
    addTaps(entry, 1, "ja", 9);
    delete entry.examples[1].clickTranslations.ja.spans[8].reading;
  });
  await assert.rejects(prepare(release), /tappable spans are incomplete/);
  fixture.finalize(release, false, undefined, entries => {
    const entry = entries.find(e => e.word.id === "crane-bird");
    addTaps(entry, 1, "en", 10, authorizedSentences["crane-bird"]);
    entry.examples[1].clickTranslations.en.spans[9].gloss.zh = "";
  });
  await assert.rejects(prepare(release), /tappable spans are incomplete/);
  fixture.finalize(release, false, undefined, entries => {
    const entry = entries.find(e => e.word.id === "crane-bird");
    addTaps(entry, 1, "ja", 10);
    delete entry.examples[1].clickTranslations.ja.spans[9].reading;
  });
  await assert.rejects(prepare(release), /tappable spans are incomplete/);
  // At the ordinary valid limit, prove the rejection is the missing reading,
  // rather than the preceding cases' excess number of tappable spans.
  fixture.finalize(release, false, undefined, entries => {
    const entry = entries.find(e => e.word.id === "crane-bird");
    addTaps(entry, 1, "ja", 8);
  });
  const validReadingPlan = await prepare(release);
  assert.equal(validReadingPlan.entries.find(e => e.word.id === "crane-bird")!.examples[1].spans.ja.filter(s => s.z).length, 8);
  fixture.finalize(release, false, undefined, entries => {
    const entry = entries.find(e => e.word.id === "crane-bird");
    addTaps(entry, 1, "ja", 8);
    delete entry.examples[1].clickTranslations.ja.spans[7].reading;
  });
  await assert.rejects(prepare(release), /tappable spans are incomplete: crane-bird:1\/ja/);
  fixture.finalize(release, false, undefined, entries => addTaps(entries.find(e => !["crane-bird", "camel"].includes(e.word.id)), 1, "en", 9));
  await assert.rejects(prepare(release), /tappable spans are incomplete/);
  const other = "travel-hokkaido-01";
  fixture.finalize(other, false, entry => addTaps(entry, 1, "en", 9));
  await assert.rejects(prepare(other), /tappable spans are incomplete/);
});

test("all registered batches use the same admission and exact retained R2 prefixes", async t => {
  const fixture = await reviewFixture(t);
  assert.equal(releases.length, 12);
  assert.equal(new Set(Object.values(registry).flat()).size, 242);
  const environment = { NODE_ENV: "test" as const, R2_ACCOUNT_ID: "a".repeat(32), R2_BUCKET: "fixture", NEXT_PUBLIC_ASSET_BASE_URL: FIXTURE_ASSET_BASE,
    R2_PUBLISHER_LOCK_READ_TOKEN: "test" };
  const directories = [...new Set(releases.map(japanReleaseMediaDirectory))];
  const rules = directories.flatMap(directory => ["word-images", "word-audio"].map(bucket => ({
    prefix: `${bucket}/${directory}`, enabled: true, condition: { type: "Indefinite" },
  })));
  t.mock.method(globalThis, "fetch", async () => Response.json({ success: true, result: { rules } }));
  for (const release of releases) {
    fixture.finalize(release);
    const snapshot = { categories: [{ id: "fixture-live" }, { id: "fixture-second" }], translations: [] };
    const reused = previouslyPublishedJapanWordIds(release).map(id =>
      ({ id, word: id, category: "fixture-live", image_url: FIXTURE_ASSET_BASE, ja: id })).sort((a,b) => a.id.localeCompare(b.id));
    const plan = await prepareJapanPublication(codeRoot, fixture.root, release, snapshot, "database", "storage", reused);
    const file = fixture.writePlan(release, plan);
    const admitted = loadPlan(file, fixture.root, release);
    assert.equal(admitted.plan.summary.storageObjects, newJapanTravelWordIds(release).length * 4);
    for (const { word } of admitted.plan.entries) assert.equal(isGuardedWord(word), true);
    assert.equal(Object.isFrozen(admitted.plan.entries[0].word), true);
    const edited = structuredClone(plan);
    edited.entries[0].word.ja = "別の語";
    const { planDigest: _discard, ...content } = edited;
    const changed = fixture.writePlan(release, { ...content, planDigest: digest(content) }, "-changed");
    assert.throws(() => loadPlan(changed, fixture.root, release), /differs from finalized content/);
    const { verifiedPrefixes } = await verifyJapanRetentionScope(environment, release);
    const directory = japanReleaseMediaDirectory(release);
    assert.deepEqual(verifiedPrefixes, [`word-images/${directory}`, `word-audio/${directory}`]);
  }
});

test("Chugoku dependencies are exact, preserve source batch coverage and reuse only the existing lock", async t => {
  const release = "travel-chugoku-01-dependencies";
  const expected = ["beach", "cliff", "fishing-boat", "forest", "hiking-trail", "hydrangea", "lighthouse",
    "paper-crane", "rock", "squid", "stone-buddha", "sunset", "tea-house"].sort();
  assert.deepEqual([...newJapanTravelWordIds(release)].sort(), expected);
  assert.deepEqual(previouslyPublishedJapanWordIds(release), []);
  assert.equal(japanReleaseMediaDirectory(release), "japan/travel-chugoku-01/");
  for (const id of expected) {
    const owners = releases.filter(batch => batch !== release && registry[batch].includes(id as never));
    assert.equal(owners.length, 1, `expected exactly one source batch for ${id}`);
    assert.ok(previouslyPublishedJapanWordIds(owners[0]).includes(id));
    assert.ok(!newJapanTravelWordIds(owners[0]).includes(id));
  }
  const fixture = await reviewFixture(t);
  const snapshot = { categories: [{ id: "fixture-live" }, { id: "fixture-second" }], translations: [] };
  for (const source of ["travel-kanto-01", "travel-kanto-02", "travel-hokkaido-01", "travel-kyushu-01", "travel-okinawa-01", "travel-okinawa-02", "travel-chubu-02"] as const) {
    fixture.finalize(source);
    await assert.rejects(prepareJapanPublication(codeRoot, fixture.root, source, snapshot, "database", "storage", []), /dependency snapshot is incomplete/);
    const reused = previouslyPublishedJapanWordIds(source).map(id =>
      ({ id, word: id, category: "fixture-live", image_url: FIXTURE_ASSET_BASE, ja: id })).sort((a, b) => a.id.localeCompare(b.id));
    const sourcePlan = await prepareJapanPublication(codeRoot, fixture.root, source, snapshot, "database", "storage", reused);
    assert.equal(sourcePlan.entries.length + sourcePlan.reused.length, registry[source].length);
  }
  fixture.finalize(release);
  const plan = await prepareJapanPublication(codeRoot, fixture.root, release, snapshot, "database", "storage", []);
  assert.equal(plan.summary.words, 13);
  assert.equal(plan.summary.storageObjects, 52);
  for (const entry of plan.entries) {
    assert.ok(entry.image.storagePath.startsWith("japan/travel-chugoku-01/"));
    assert.ok(entry.headwordAudio[0].storagePath.startsWith("japan/travel-chugoku-01/"));
    assert.ok(entry.examples.every(example => example.audio[0].storagePath.startsWith("japan/travel-chugoku-01/")));
  }
  fixture.finalize(release, false, undefined, entries => entries.pop());
  await assert.rejects(prepareJapanPublication(codeRoot, fixture.root, release, snapshot, "database", "storage", []), /registered word IDs/);
});

test("Chugoku dependency retention cannot be replaced by a different or broader lock", async t => {
  const environment = { NODE_ENV: "test" as const, R2_ACCOUNT_ID: "a".repeat(32), R2_BUCKET: "fixture", NEXT_PUBLIC_ASSET_BASE_URL: FIXTURE_ASSET_BASE,
    R2_PUBLISHER_LOCK_READ_TOKEN: "test" };
  let rules: object[] = ["word-images", "word-audio"].map(bucket => ({
    prefix: `${bucket}/japan/travel-chugoku-01/`, enabled: true, condition: { type: "Indefinite" },
  }));
  t.mock.method(globalThis, "fetch", async () => Response.json({ success: true, result: { rules } }));
  const verified = await verifyJapanRetentionScope(environment, "travel-chugoku-01-dependencies");
  assert.deepEqual(verified.verifiedPrefixes, ["word-images/japan/travel-chugoku-01/", "word-audio/japan/travel-chugoku-01/"]);
  rules = rules.slice(0, 1);
  await assert.rejects(verifyJapanRetentionScope(environment, "travel-chugoku-01-dependencies"), /missing an enabled indefinite lock/);
  rules.push({ prefix: "word-audio/japan/", enabled: true, condition: { type: "Indefinite" } });
  await assert.rejects(verifyJapanRetentionScope(environment, "travel-chugoku-01-dependencies"), /retention extends outside/);
});

test("Japan publisher applies, resumes and rolls back mixed categories on isolated PostgreSQL", { skip: !db }, async t => {
  const fixture = await reviewFixture(t);
  const connection = new URL(db!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(connection.hostname));
  assert.equal(connection.pathname, "/tuji_credits_test");
  const name = `japan_publish_${randomUUID().slice(0, 8)}`;
  const admin = postgres(connection.toString(), { max: 1 });
  await admin.unsafe(`CREATE DATABASE ${name}`);
  connection.pathname = `/${name}`;
  const sql = postgres(connection.toString(), { max: 1, onnotice: () => {} });
  const lockSql = postgres(connection.toString(), { max: 1, onnotice: () => {} });
  try {
    for (const statement of migrateDdlFor(new Set([...CATALOGUE_TABLES, "word_media", "word_example_media", "word_tags", "tags"]))) {
      await sql.unsafe(statement);
    }
    await sql.unsafe(`
      CREATE TABLE user_cards (card_id BIGINT);
      CREATE TABLE user_favorites (word_id TEXT);
      CREATE TABLE user_learned (word_id TEXT);
      CREATE TABLE user_words (word_id TEXT);
      CREATE TABLE study_logs (word_id TEXT);
      CREATE TABLE study_reports (word_id TEXT);
      CREATE TABLE user_atlas_items (canonical_word_id TEXT);
      CREATE TABLE user_settings (study_category TEXT, study_categories TEXT);
      INSERT INTO categories (id, name, name_zh, emoji) VALUES ('fixture-second', 'Existing', '既有', '⛩️');
      INSERT INTO category_translations (category_id, language, name) VALUES ('fixture-second', 'ja', '既存');
      INSERT INTO words (id, word, category, part_of_speech, pronunciation, image_url, status)
        VALUES ('snow', 'snow', 'fixture-second', 'noun', '', 'https://assets.fixture.test/snow.webp', 'published'),
          ('sea-turtle', 'sea turtle', 'fixture-second', 'noun', '', 'https://assets.fixture.test/sea-turtle.webp', 'published');
      INSERT INTO word_terms (word_id, language, term) VALUES ('snow', 'ja', '雪'), ('sea-turtle', 'ja', 'ウミガメ');

    `);
    const hostFingerprint = databaseHostFingerprint(connection.toString());
    const target = { hostFingerprint, storageBackend: "r2" as const, storageFingerprint: "fixture-r2" };
    const confirmed = { confirmHost: hostFingerprint, confirmStorage: target.storageFingerprint };
    const original = await snapshotJapanCategories(sql, ["fixture-second"]);
    const release = "travel-hokkaido-02";
    fixture.finalize(release, true, entry => {
      entry.audio.voice = null;
      entry.audio.model = null;
      entry.examples[0].audio.model = null;
    });
    const prior = await snapshotJapanDependencies(sql, previouslyPublishedJapanWordIds(release));
    const plan = await prepareJapanPublication(codeRoot, fixture.root, release, original, hostFingerprint, target.storageFingerprint, prior);
    const file = fixture.writePlan(release, plan);
    const { storage, objects, state } = memoryStorage();
    let retentionChecks = 0;
    const deps = { root: fixture.root, sql, lockSql, storage, target, expectedRelease: release,
      verifyRetentionScope: async () => { retentionChecks++; }, log: () => {} };
    assert.equal((await publishRelease(file, { mode: "dry-run" }, deps)).status, "dry-run");
    assert.equal(objects.size, 0);

    state.failAfterPuts = 1;
    await assert.rejects(publishRelease(file, { mode: "apply", ...confirmed }, deps));
    const journalDirectory = path.join(fixture.root, "output", `${release}-publication`);
    const journal = path.join(journalDirectory, fs.readdirSync(journalDirectory).find(name => name.startsWith("apply-manifest-"))!);
    const first: ApplyManifest = JSON.parse(fs.readFileSync(journal, "utf8"));
    assert.equal(first.status, "failed");
    state.failAfterPuts = Infinity;
    const applied = await publishRelease(file, { mode: "apply", resume: journal, ...confirmed }, deps);
    const completed: ApplyManifest = JSON.parse(fs.readFileSync(journal, "utf8"));
    assert.equal(applied.status, "applied");
    assert.deepEqual(completed.resolvedExampleIds, first.resolvedExampleIds);
    assert.equal(objects.size, plan.summary.storageObjects);
    assert.ok(retentionChecks >= 4);
    assert.deepEqual(await snapshotJapanCategories(sql, ["fixture-second"]), original);
    assert.equal((await sql`SELECT count(*)::int AS n FROM words WHERE status = 'published' AND audio_url IS NULL AND id <> ALL(${['snow', 'sea-turtle']})`)[0].n, newJapanTravelWordIds(release).length);
    assert.equal((await sql`SELECT count(*)::int AS n FROM word_example_media WHERE locale = 'ja-JP'`)[0].n, plan.summary.examples);
    const unknownHeadword = (await sql`SELECT model, metadata FROM word_media WHERE word_id = ${plan.entries[0].word.id} AND kind = 'audio'`)[0];
    assert.equal(unknownHeadword.model, null);
    assert.equal(unknownHeadword.metadata.voice, null);
    const unknownExample = (await sql`SELECT m.model FROM word_example_media m JOIN word_examples e ON e.id = m.example_id WHERE e.word_id = ${plan.entries[0].word.id} AND e.sort_order = 0 AND m.locale = 'ja-JP'`)[0];
    assert.equal(unknownExample.model, null);

    // Publish the cross-batch subset first; source batches must then reuse its
    // rows instead of attempting a second insert.
    const dependencyRelease = "travel-chugoku-01-dependencies";
    fixture.finalize(dependencyRelease, false, undefined, entries => {
      for (const entry of entries) entry.word.category = "fixture-second";
    });
    const dependencyBefore = await snapshotJapanCategories(sql, ["fixture-second"]);
    let dependencyPlan = await prepareJapanPublication(codeRoot, fixture.root, dependencyRelease,
      dependencyBefore, hostFingerprint, target.storageFingerprint, []);
    let dependencyFile = fixture.writePlan(dependencyRelease, dependencyPlan);
    const dependencyMock = memoryStorage();
    const dependencyDeps = { ...deps, storage: dependencyMock.storage, expectedRelease: dependencyRelease };
    assert.equal((await publishRelease(dependencyFile, { mode: "dry-run" }, dependencyDeps)).status, "dry-run");
    dependencyMock.state.failAfterPuts = 1;
    await assert.rejects(publishRelease(dependencyFile, { mode: "apply", ...confirmed }, dependencyDeps));
    const dependencyDirectory = path.join(fixture.root, "output", `${dependencyRelease}-publication`);
    const abandonedJournal = path.join(dependencyDirectory, fs.readdirSync(dependencyDirectory).find(n => n.startsWith("apply-manifest-"))!);
    const failedBytes = fs.readFileSync(abandonedJournal);
    const failedManifest: ApplyManifest = JSON.parse(failedBytes.toString("utf8"));
    assert.equal(failedManifest.status, "failed");
    await assert.rejects(publishRelease(dependencyFile, { mode: "rollback", manifest: abandonedJournal, ...confirmed, confirmStorage: "wrong" }, dependencyDeps), /write refused/);
    assert.deepEqual(fs.readFileSync(abandonedJournal), failedBytes);
    const modifiedManifest = structuredClone(failedManifest);
    modifiedManifest.storageObjects[0].contentSha256 = "0".repeat(64);
    fs.writeFileSync(abandonedJournal, JSON.stringify(modifiedManifest));
    await assert.rejects(publishRelease(dependencyFile, { mode: "rollback", manifest: abandonedJournal, ...confirmed }, dependencyDeps), /manifest Storage plan/);
    fs.writeFileSync(abandonedJournal, failedBytes);
    const [objectKey, originalObject] = [...dependencyMock.objects.entries()][0];
    dependencyMock.objects.set(objectKey, { ...originalObject, bytes: Buffer.from("changed") });
    await assert.rejects(publishRelease(dependencyFile, { mode: "rollback", manifest: abandonedJournal, ...confirmed }, dependencyDeps), /remote bytes do not match/);
    assert.deepEqual(fs.readFileSync(abandonedJournal), failedBytes);
    dependencyMock.objects.set(objectKey, originalObject);
    const uncertain = failedManifest.storageObjects.find(object => object.uploadIntent && !object.uploadedByRun)!;
    assert.ok(uncertain);
    const originalFetch = dependencyMock.storage.fetch;
    dependencyMock.storage.fetch = async url => url === uncertain.url ?
      { status: 200, contentType: uncertain.mimeType, bytes: Buffer.from("ambiguous") } : originalFetch(url);
    await assert.rejects(publishRelease(dependencyFile, { mode: "rollback", manifest: abandonedJournal, ...confirmed }, dependencyDeps), /Storage intent has uncertain state/);
    assert.deepEqual(fs.readFileSync(abandonedJournal), failedBytes);
    dependencyMock.storage.fetch = originalFetch;
    const firstDependency = dependencyPlan.entries[0].word;
    await sql`INSERT INTO words (id, word, category, part_of_speech, pronunciation, image_url, status)
      VALUES (${firstDependency.id}, 'outside partial insert', 'fixture-second', 'noun', '', 'https://assets.fixture.test/partial.webp', 'draft')`;
    await assert.rejects(publishRelease(dependencyFile, { mode: "rollback", manifest: abandonedJournal, ...confirmed }, dependencyDeps), /planned words exist/);
    assert.deepEqual(fs.readFileSync(abandonedJournal), failedBytes);
    await sql`DELETE FROM words WHERE id = ${firstDependency.id}`;
    const retainedCount = dependencyMock.objects.size;
    assert.equal((await publishRelease(dependencyFile, { mode: "rollback", manifest: abandonedJournal, ...confirmed }, dependencyDeps)).status, "abandoned-storage-retained");
    const abandoned: ApplyManifest = JSON.parse(fs.readFileSync(abandonedJournal, "utf8"));
    assert.deepEqual(abandoned.abandonedStorage, { present: retainedCount, absent: 52 - retainedCount });
    assert.equal(dependencyMock.objects.size, retainedCount);
    await assert.rejects(publishRelease(dependencyFile, { mode: "apply", resume: abandonedJournal, ...confirmed }, dependencyDeps), /resume refused/);
    // A reviewed correction changes the pinned source and requires a new plan.
    fixture.finalize(dependencyRelease, false, entry => { entry.word.en = `corrected ${entry.word.en}`; }, entries => {
      for (const entry of entries) entry.word.category = "fixture-second";
    });
    const correctedPlan = await prepareJapanPublication(codeRoot, fixture.root, dependencyRelease,
      dependencyBefore, hostFingerprint, target.storageFingerprint, []);
    assert.notEqual(correctedPlan.planDigest, dependencyPlan.planDigest);
    dependencyPlan = correctedPlan;
    dependencyFile = fixture.writePlan(dependencyRelease, dependencyPlan, "-corrected");
    dependencyMock.state.failAfterPuts = Infinity;
    const dependencyApplied = await publishRelease(dependencyFile, { mode: "apply", ...confirmed }, dependencyDeps);
    assert.equal(dependencyApplied.status, "applied");
    const dependencyJournal = dependencyApplied.manifestFile!;
    assert.equal(dependencyMock.objects.size, 52);

    const other = "travel-okinawa-01";
    fixture.finalize(other, true);
    const existing = await snapshotJapanCategories(sql, ["fixture-second", "outdoor-activities"]);
    const otherPrior = await snapshotJapanDependencies(sql, previouslyPublishedJapanWordIds(other));
    const otherPlan = await prepareJapanPublication(codeRoot, fixture.root, other, existing, hostFingerprint, target.storageFingerprint, otherPrior);
    assert.equal(otherPlan.summary.categoryImages, 0);
    const otherFile = fixture.writePlan(other, otherPlan);
    const otherDeps = { ...deps, expectedRelease: other };
    assert.equal((await publishRelease(otherFile, { mode: "apply", ...confirmed }, otherDeps)).status, "applied");
    assert.deepEqual(await snapshotJapanCategories(sql, ["fixture-second", "outdoor-activities"]), existing);
    // The source release reuses cliff/rock/sunset logically, without any
    // database relation. Deleting the cross-batch release must still refuse.
    const dependencyManifestBytes = fs.readFileSync(dependencyJournal);
    const dependencyManifest: ApplyManifest = JSON.parse(dependencyManifestBytes.toString("utf8"));
    await assert.rejects(publishRelease(dependencyFile, { mode: "rollback", manifest: dependencyJournal, ...confirmed }, dependencyDeps), /cross-release dependencies are not fully tracked/);
    assert.deepEqual(fs.readFileSync(dependencyJournal), dependencyManifestBytes);
    await assert.rejects(rollbackDatabase(sql, loadPlan(dependencyFile, fixture.root, dependencyRelease).plan, dependencyManifest), /cross-release dependencies are not fully tracked/);
    assert.equal((await sql`SELECT count(*)::int AS n FROM words WHERE id = ANY(${newJapanTravelWordIds(dependencyRelease)})`)[0].n, 13);
    await assert.rejects(publishRelease(file, { mode: "rollback", manifest: journal, ...confirmed }, deps), /category is used by other words/);
    const otherDir = path.join(fixture.root, "output", `${other}-publication`);
    const otherJournal = path.join(otherDir, fs.readdirSync(otherDir).find(item => item.startsWith("apply-manifest-"))!);
    assert.equal((await publishRelease(otherFile, { mode: "rollback", manifest: otherJournal, ...confirmed }, otherDeps)).status, "rolled-back-storage-retained");
    assert.equal((await publishRelease(file, { mode: "rollback", manifest: journal, ...confirmed }, deps)).status, "rolled-back-storage-retained");
    assert.deepEqual(await snapshotJapanCategories(sql, ["fixture-second", "outdoor-activities"]), original);
    assert.deepEqual(await snapshotJapanDependencies(sql, ["snow"]), prior);
    assert.deepEqual(await snapshotJapanDependencies(sql, previouslyPublishedJapanWordIds(other)), otherPrior);
    // Exercise the owner-specific Chugoku tap limits through an isolated transaction,
    // interrupted apply, resume, stored spans, and rollback.
    const chugoku = "travel-chugoku-01";
    fixture.finalize(chugoku, false, undefined, entries => {
      for (const entry of entries) entry.word.category = "fixture-second";
      for (const id of ["crane-bird", "camel"]) {
        const example = entries.find(e => e.word.id === id)!.examples[1];
        const sentence = id === "crane-bird" ?
          "We asked where we would be able to watch cranes and leave them undisturbed." :
          "We watched the camel stand up, then waited until it began walking before moving on.";
        const count = id === "crane-bird" ? 10 : 9;
        const spans = Array.from({ length: count }, (_, i) => ({ text: sentence.slice(Math.floor(i * sentence.length / count), Math.floor((i + 1) * sentence.length / count)), gloss: { en: "word", ja: "語", zh: "詞" } }));
        example.en = sentence;
        example.clickTranslations.en.spans = spans;
      }
    });
    const chugokuBefore = await snapshotJapanCategories(sql, ["fixture-second"]);
    const chugokuPrior = await snapshotJapanDependencies(sql, previouslyPublishedJapanWordIds(chugoku));
    const chugokuPlan = await prepareJapanPublication(codeRoot, fixture.root, chugoku, chugokuBefore, hostFingerprint, target.storageFingerprint, chugokuPrior);
    const chugokuFile = fixture.writePlan(chugoku, chugokuPlan);
    const mock = memoryStorage();
    const chugokuDeps = { ...deps, storage: mock.storage, expectedRelease: chugoku };
    assert.equal((await publishRelease(chugokuFile, { mode: "dry-run" }, chugokuDeps)).status, "dry-run");
    mock.state.failAfterPuts = 1;
    await assert.rejects(publishRelease(chugokuFile, { mode: "apply", ...confirmed }, chugokuDeps));
    const chugokuDir = path.join(fixture.root, "output", `${chugoku}-publication`);
    const chugokuJournal = path.join(chugokuDir, fs.readdirSync(chugokuDir).find(n => n.startsWith("apply-manifest-"))!);
    mock.state.failAfterPuts = Infinity;
    assert.equal((await publishRelease(chugokuFile, { mode: "apply", resume: chugokuJournal, ...confirmed }, chugokuDeps)).status, "applied");
    for (const id of ["crane-bird", "camel"]) {
      const sentence = chugokuPlan.entries.find(e => e.word.id === id)!.examples[1].en;
      const rows = await sql`SELECT count(*)::int AS n FROM sentence_spans WHERE sentence_language = 'en' AND sentence = ${sentence}`;
      assert.equal(rows[0].n, id === "crane-bird" ? 10 : 9);
    }
    assert.equal((await publishRelease(chugokuFile, { mode: "rollback", manifest: chugokuJournal, ...confirmed }, chugokuDeps)).status, "rolled-back-storage-retained");
    const remaining = await sql`SELECT count(*)::int AS n FROM words WHERE id = ANY(${['crane-bird', 'camel']})`;
    assert.equal(remaining[0].n, 0);
    // Refuse even after known source batches are rolled back: other logical
    // dependants may exist and are not fully tracked by the database.
    await assert.rejects(publishRelease(dependencyFile, { mode: "rollback", manifest: dependencyJournal, ...confirmed }, dependencyDeps), /cross-release dependencies are not fully tracked/);
    assert.equal((await sql`SELECT count(*)::int AS n FROM words WHERE id = ANY(${newJapanTravelWordIds(dependencyRelease)})`)[0].n, 13);

  } finally {
    await lockSql.end();
    await sql.end();
    await admin.unsafe(`DROP DATABASE ${name}`);
    await admin.end();
  }
});
