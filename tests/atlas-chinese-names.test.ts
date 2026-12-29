import assert from "node:assert/strict";
import test from "node:test";
import entries from "../data/atlas-name-corrections/2026-12.json";
import { primaryChinese } from "../types";

test("reviewed Chinese names replace duplicated explanations in catalogue glosses", () => {
  assert.equal(new Set(entries.map(({id}) => id)).size, entries.length);
  for (const entry of entries) {
    assert.ok(entry.before && entry.name && entry.ja && entry.category, entry.id);
    assert.match(entry.before, /[。！？；]/, entry.id);
    assert.doesNotMatch(entry.name, /[。！？；]/, entry.id);
    assert.equal(primaryChinese([{language: "zh", definition: entry.name, sortOrder: 0}]), entry.name);
  }
  assert.equal(entries.find(({id}) => id === "sacred-tree")?.name, "神木");
  assert.equal(entries.find(({id}) => id === "maglev-train")?.name, "磁浮列車");
});
