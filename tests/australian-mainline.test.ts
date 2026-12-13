import assert from "node:assert/strict";
import test from "node:test";
import { australianMainlineExcludedIds, excludedFromAustralianMainline } from "../lib/australian-mainline";

test("approved exclusions leave only the Australian mainline", () => {
  assert.equal(australianMainlineExcludedIds.length, 11);
  assert.equal(new Set(australianMainlineExcludedIds).size, 11);
  for (const id of australianMainlineExcludedIds) {
    assert.equal(excludedFromAustralianMainline(id, "zh-en"), true);
    assert.equal(excludedFromAustralianMainline(id, "zh-ja"), false);
  }
  assert.equal(excludedFromAustralianMainline("passport", "zh-en"), false);
  assert.equal(excludedFromAustralianMainline("tobacco-display", "zh-en"), true);
  assert.equal(excludedFromAustralianMainline("plastic-cutlery-dispenser", "zh-en"), true);
});
