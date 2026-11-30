// Pins 地區 (lib/destinations.ts, parent repo ADR 0004) and how it meets the
// learning direction older apps still send.
//
// THE RED LINES:
//   - A settings row or write always ends with a 地區 learned in its
//     direction. A stated direction decides the language; a 地區 that
//     disagrees with it is replaced, never trusted.
//   - An app from before 地區 (no `destination` anywhere) is answered exactly
//     as before: `?learning=zh-ja` is 日本, `zh-en` is 澳洲.
//   - 澳洲 offers no 旅遊 主題組合 while it has no travel content.

import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_DESTINATION,
  DESTINATIONS,
  defaultDestinationFor,
  destinationScopeOf,
  learningDirectionFor,
  localizeDestinations,
} from "../lib/destinations";
import { DEFAULT_SETTINGS, normalizeSettings, placeAndLanguage, settingsFromWrite } from "../lib/settings";
import { hasExplicitLanguageScope, readDestinationScope, readLearningDirection } from "../lib/cache-headers";
import { TOPIC_PRESETS, topicPresetsFor } from "../lib/topic-presets";
import { TRAVEL_DESTINATIONS } from "../lib/travel/destinations";
import { AUSTRALIAN_RENTAL_WORDS, legacyRentalWordVisible } from "../lib/australian-categories";

const req = (query: string) => new Request(`https://test.invalid/api/x${query}`);

test("each direction is learned in at least one 地區, and the first one is a new account's", () => {
  assert.equal(new Set(DESTINATIONS.map((d) => d.id)).size, DESTINATIONS.length);
  assert.equal(defaultDestinationFor("zh-ja"), "japan");
  assert.equal(defaultDestinationFor("zh-en"), "australia");
  assert.equal(DEFAULT_DESTINATION, DESTINATIONS[0].id);
  assert.equal(DEFAULT_SETTINGS.destination, DEFAULT_DESTINATION);
  assert.equal(DEFAULT_SETTINGS.learningDirection, learningDirectionFor(DEFAULT_DESTINATION));
});

test("every 地區 is named in every interface language", () => {
  for (const lang of ["zh-Hant", "zh-Hans", "ja", "en"] as const) {
    for (const d of localizeDestinations(lang)) {
      for (const field of [d.name, d.atlasTitle, d.atlasSubtitle]) assert.ok(field.trim(), `${d.id} ${lang}`);
    }
  }
  const hans = localizeDestinations("zh-Hans").find((d) => d.id === "australia");
  assert.equal(hans?.atlasTitle, "澳大利亚图鉴");
  assert.deepEqual(
    localizeDestinations("en").map((d) => [d.id, d.targetLanguage, d.learningDirection]),
    [["australia", "en", "zh-en"], ["japan", "ja", "zh-ja"]],
  );
});

test("a stated direction decides the language, and a 地區 that disagrees is replaced", () => {
  assert.deepEqual(placeAndLanguage("zh-ja", undefined), { learningDirection: "zh-ja", destination: "japan" });
  assert.deepEqual(placeAndLanguage("zh-en", undefined), { learningDirection: "zh-en", destination: "australia" });
  assert.deepEqual(placeAndLanguage("zh-ja", "japan"), { learningDirection: "zh-ja", destination: "japan" });
  // A stale 地區 echoed by an app that just switched direction.
  assert.deepEqual(placeAndLanguage("zh-en", "japan"), { learningDirection: "zh-en", destination: "australia" });
  // No direction: the 地區 decides both.
  assert.deepEqual(placeAndLanguage(undefined, "japan"), { learningDirection: "zh-ja", destination: "japan" });
  assert.deepEqual(placeAndLanguage("klingon", "mars"), { learningDirection: "zh-en", destination: "australia" });
});

test("a stored row reads its 地區, or its direction's when the column is empty or disagrees", () => {
  assert.equal(normalizeSettings({ learningDirection: "zh-ja", destination: null as never }).destination, "japan");
  assert.equal(normalizeSettings({ learningDirection: "zh-en", destination: "japan" }).destination, "australia");
  assert.equal(normalizeSettings({}).destination, "australia");
});

test("a write without a 地區 keeps the stored one while it still fits", () => {
  const japan = normalizeSettings({ learningDirection: "zh-ja", destination: "japan" });
  const australia = normalizeSettings({ learningDirection: "zh-en", destination: "australia" });
  // An old app saving its daily goal, same direction.
  assert.equal(settingsFromWrite({ learningDirection: "zh-ja", dailyGoal: 20 }, japan).destination, "japan");
  // An old app switching to English from 日本.
  assert.deepEqual(
    [settingsFromWrite({ learningDirection: "zh-en" }, japan).learningDirection, settingsFromWrite({ learningDirection: "zh-en" }, japan).destination],
    ["zh-en", "australia"],
  );
  // A new app naming the 地區 only.
  const moved = settingsFromWrite({ destination: "japan", dailyGoal: 5 }, australia);
  assert.deepEqual([moved.learningDirection, moved.destination, moved.dailyGoal], ["zh-ja", "japan", 5]);
  // Garbage bodies clamp, as before.
  for (const body of [null, "x", 3, ["zh-ja"]]) assert.equal(settingsFromWrite(body, japan).destination, "japan");
});

test("a request states its 地區 by ?destination=, or by the ?learning= of older apps", () => {
  const scope = (q: string) => destinationScopeOf(new URLSearchParams(q));
  assert.equal(scope("learning=zh-ja"), "japan");
  assert.equal(scope("learning=zh-en"), "australia");
  assert.equal(scope("destination=japan"), "japan");
  assert.equal(scope("destination=japan&learning=zh-en"), "japan");
  assert.equal(scope("destination=mars&learning=zh-ja"), "japan");
  assert.equal(scope("lang=ja"), undefined);
  assert.equal(readDestinationScope(req("?destination=australia")), "australia");
  assert.equal(readLearningDirection(req("?destination=japan")), "zh-ja");
  assert.equal(readLearningDirection(req("?learning=zh-ja")), "zh-ja");
  assert.equal(readLearningDirection(req(""), "zh-ja"), "zh-ja");
  assert.equal(hasExplicitLanguageScope(req("?lang=zh-Hant&destination=japan")), true);
  assert.equal(hasExplicitLanguageScope(req("?lang=zh-Hant&learning=zh-ja")), true);
  assert.equal(hasExplicitLanguageScope(req("?destination=japan")), false);
});

test("a request naming a 地區 may see regional rental words like one naming a direction", () => {
  const id = AUSTRALIAN_RENTAL_WORDS[0];
  assert.equal(legacyRentalWordVisible(id, "https://test.invalid/api/words?destination=australia"), true);
  assert.equal(legacyRentalWordVisible(id, "https://test.invalid/api/words?learning=zh-en"), true);
  assert.equal(legacyRentalWordVisible(id, "https://test.invalid/api/words?lang=zh-Hant"), false);
});

test("each 地區 has its own 主題組合, and 澳洲 has no 旅遊 set yet", () => {
  assert.deepEqual(topicPresetsFor("australia").map((p) => p.id), ["student", "working-holiday"]);
  assert.deepEqual(topicPresetsFor("japan").map((p) => p.id), ["student", "working-holiday", "travel"]);
  assert.equal(topicPresetsFor(undefined), TOPIC_PRESETS);
  for (const d of DESTINATIONS) {
    assert.equal(topicPresetsFor(d.id).filter((p) => p.isDefault).length, 1, `${d.id} needs one default preset`);
  }
});

test("every travel destination is a 地區, in that 地區's language", () => {
  for (const t of TRAVEL_DESTINATIONS) {
    const d = DESTINATIONS.find((x) => x.id === t.id);
    assert.ok(d, `${t.id} is not a 地區`);
    assert.equal(t.language, d.learningDirection === "zh-ja" ? "ja" : "en", t.id);
  }
});
