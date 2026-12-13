import assert from "node:assert/strict";
import test from "node:test";
import { applyAustralianDefinition, australianDefinition } from "../lib/australian-definition-corrections";
import type { Word } from "../types";

test("Australian stop-sign explanation matches its octagonal image and leaves Japan untouched", () => {
  const examples = [{ en: "Come to a complete stop at the stop sign." }];
  const word = {
    id: "stop-sign", chinese: "停車標誌", chineseDefinition: "日本紅色倒三角形。",
    englishDefinition: "In Japan, a red inverted triangular sign.",
    definitions: [{ language: "zh", definition: "停車標誌", sortOrder: 0 }], examples,
  } as unknown as Word;
  const au = applyAustralianDefinition(word, "zh-en", "zh-Hant", true);
  assert.match(au.chineseDefinition!, /八角形/);
  assert.match(au.englishDefinition!, /octagonal/);
  assert.equal(au.examples, examples);
  assert.equal(applyAustralianDefinition(word, "zh-ja", "zh-Hant", true), word);
  assert.equal(applyAustralianDefinition(word, "zh-en", "zh-Hant", false), word);
  assert.match(word.chineseDefinition!, /日本/);
  assert.match(australianDefinition("stop-sign", "zh-en", "zh-Hans")!, /八角形/);
});

test("English monolingual gloss and explanation agree for all corrected concepts", () => {
  for (const id of ["international-driving-permit", "express-mail", "stop-sign"]) {
    const source = { id, chinese: "old", englishDefinition: "old", definitions: [{ language: "en", definition: "old", sortOrder: 0 }] } as unknown as Word;
    const out = applyAustralianDefinition(source, "zh-en", "en", true);
    assert.equal(out.chinese, out.englishDefinition);
    assert.equal(out.definitions[0].definition, out.englishDefinition);
    assert.doesNotMatch(out.chinese, /japan/i);
  }
});
