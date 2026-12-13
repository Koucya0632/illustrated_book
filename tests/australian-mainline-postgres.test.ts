import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import postgres from "postgres";
import ts from "typescript";
import { australianMainlineExcludedIds } from "../lib/australian-mainline";
import { hiddenAustralianIds } from "../lib/australian-word-variants";
import { australianRentalGate } from "../lib/catalogue/australian-rental-gate";
import { hintDefinition } from "../lib/study-hint";

const url = process.env.AU_TEST_DATABASE_URL;
// User-approved Australian mainline exclusions, independent of the runtime list.
const expectedExcludedIds = [
  "health-insurance-eligibility-certificate", "my-number-card", "residence-card",
  "residence-certificate", "seal-registration-card", "seal-registration-certificate",
  "ten-yen-coin", "school-communication-notebook", "fare-adjustment-machine",
  "tobacco-display", "plastic-cutlery-dispenser",
];
// Historical P0 review categories; this is a fixture, not a live DB snapshot.
const fixtureCategories: Record<string, string> = {
  "ten-yen-coin": "bank", "school-communication-notebook": "campus",
  "plastic-cutlery-dispenser": "convenience-store", "tobacco-display": "convenience-store",
  "fare-adjustment-machine": "station-commuting",
};

test("mainline exclusion preserves explicit study, review and existing progress", { skip: !url }, async () => {
  assert.deepEqual(new Set(australianMainlineExcludedIds), new Set(expectedExcludedIds));
  assert.equal(australianMainlineExcludedIds.length, expectedExcludedIds.length);
  const parsed = new URL(url!);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname));
  assert.equal(parsed.pathname, "/tuji_au_test");
  const sql = postgres(url!, { max: 1 });
  const schema = `p0_mainline_${process.pid}_${Date.now()}`;
  const user = "00000000-0000-4000-8000-000000000001";
  const reviewUser = "00000000-0000-4000-8000-000000000003";
  try {
    await sql.unsafe(`CREATE SCHEMA ${schema}`);
    await sql.unsafe(`SET search_path TO ${schema}`);
    await sql.unsafe(`
      CREATE TABLE words (id text PRIMARY KEY, word text, category text, status text, deleted_at timestamptz,
        chinese_definition text, image_url text, pronunciation text, cefr_level text);
      CREATE TABLE cards (id bigint PRIMARY KEY, word_id text REFERENCES words(id), card_type text,
        front text, back text, explanation text, tags text[], deck_key text);
      CREATE TABLE user_cards (user_id uuid, card_id bigint REFERENCES cards(id), status text, interval_days numeric,
        next_review_at timestamptz, review_count int, mistake_count int, last_rating text,
        last_reviewed_at timestamptz, created_at timestamptz, PRIMARY KEY(user_id, card_id));
      CREATE TABLE word_terms (word_id text, language text, term text, pronunciation text, reading text, reading_segments jsonb);
      CREATE TABLE word_definitions (word_id text, language text, definition text, sort_order int);
      CREATE TABLE user_word_list_items (list_id uuid, word_id text);
    `);
    const ids = [...australianMainlineExcludedIds, "passport"];
    for (const [index, id] of ids.entries()) {
      const category = fixtureCategories[id] ?? "identity-documents";
      await sql`INSERT INTO words VALUES (${id},${id},${category},'published',null,'','','','A1')`;
      await sql`INSERT INTO cards VALUES (${index + 1},${id},'word','front',${id},null,'{}','image-en')`;
      await sql`INSERT INTO cards VALUES (${index + 101},${id},'word','front',${id},null,'{}','image-ja')`;
    }
    const existingId = "tobacco-display";
    const existingCardId = ids.indexOf(existingId) + 1;
    assert.ok(existingCardId > 0);
    await sql`INSERT INTO user_cards VALUES (${user}::uuid,${existingCardId},'learning',1,now()-interval '1 day',1,0,'good',now(),now())`;
    for (const [index] of australianMainlineExcludedIds.entries()) {
      await sql`INSERT INTO user_cards VALUES (${reviewUser}::uuid,${index + 1},'learning',1,now()-interval '1 day',1,0,'good',now(),now())`;
    }
    const list = "00000000-0000-4000-8000-000000000002";
    await sql`INSERT INTO user_word_list_items VALUES (${list}::uuid,${"plastic-cutlery-dispenser"})`;

    // Exercise the repository's actual SQL functions with only their DB/cache
    // dependencies injected; no production database or user rows are used.
    const file = ts.createSourceFile("cards-db.ts", fs.readFileSync(new URL("../lib/cards-db.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
    const names = ["fetchDue", "studyStatsRaw", "categoryProgressRaw"];
    const source = names.map((name) => {
      const declaration = file.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name);
      assert.ok(declaration, name);
      return declaration.getText(file).replace(/^export\s+/, "");
    }).join("\n");
    const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
    // Exercise the existing direction visibility rules too: a separate hidden
    // list could otherwise remove a reviewed word before the new-only filter.
    const dependencies = { requireSql: () => sql, australianRentalGate, hiddenAustralianIds, australianMainlineExcludedIds, hintDefinition };
    const { fetchDue, studyStatsRaw, categoryProgressRaw } = new Function(...Object.keys(dependencies), `${js}\nreturn {${names.join(",")}}`)(...Object.values(dependencies));

    const automatic = await fetchDue(user, 50, 50, { deckKeys: ["image-en"] }, "new");
    assert.deepEqual(automatic.map((row: { word: { id: string } }) => row.word.id), ["passport"]);
    const reviews = await fetchDue(user, 50, 50, { deckKeys: ["image-en"] }, "review");
    assert.deepEqual(reviews.map((row: { word: { id: string } }) => row.word.id), [existingId]);
    const allExcludedReviews = await fetchDue(reviewUser, 50, 50, { deckKeys: ["image-en"] }, "review");
    assert.deepEqual(
      new Set(allExcludedReviews.map((row: { word: { id: string } }) => row.word.id)),
      new Set(expectedExcludedIds),
    );
    const selected = await fetchDue(user, 50, 50, { deckKeys: ["image-en"], wordListId: list }, "new");
    assert.deepEqual(selected.map((row: { word: { id: string } }) => row.word.id), ["plastic-cutlery-dispenser"]);
    const japan = await fetchDue(user, 50, 50, { deckKeys: ["image-ja"] }, "new");
    assert.equal(japan.length, ids.length);
    const stats = await studyStatsRaw(user, [], "image-en", "UTC", []);
    assert.deepEqual({ total: stats.total, seen: stats.seen, due: stats.due, new: stats.new }, { total: 2, seen: 1, due: 1, new: 1 });
    const allStats = await studyStatsRaw(reviewUser, [], "image-en", "UTC", []);
    assert.deepEqual({ total: allStats.total, seen: allStats.seen, due: allStats.due, new: allStats.new }, { total: 12, seen: 11, due: 11, new: 1 });
    const progress = await categoryProgressRaw(user, "image-en");
    assert.deepEqual(Object.fromEntries(progress.map((row: { category: string; total: number; seen: number }) => [row.category, [row.total, row.seen]])), {
      "convenience-store": [1, 1], "identity-documents": [1, 0],
    });
    const allProgress = await categoryProgressRaw(reviewUser, "image-en");
    assert.deepEqual(Object.fromEntries(allProgress.map((row: { category: string; total: number; seen: number }) => [row.category, [row.total, row.seen]])), {
      "bank": [1, 1], "campus": [1, 1], "convenience-store": [2, 2],
      "identity-documents": [7, 6], "station-commuting": [1, 1],
    });
  } finally {
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.end();
  }
});
