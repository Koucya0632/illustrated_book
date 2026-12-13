import assert from "node:assert/strict";
import test from "node:test";
import { applyAustralianCategoryImage, validateAustralianCategoryImages } from "../lib/australian-category-images";
import type { Category } from "../types";

test("regional covers never replace the Japanese or unscoped cover", () => {
  const base = { id: "bank", imageUrl: "https://example.test/japan.webp" } as Category;
  const source = { bank: "https://example.test/australia.webp" };
  validateAustralianCategoryImages(source);
  assert.equal(applyAustralianCategoryImage(base, "zh-en", source).imageUrl, source.bank);
  assert.equal(applyAustralianCategoryImage(base, "zh-ja", source), base);
  assert.equal(applyAustralianCategoryImage(base, undefined, source), base);
  assert.equal(base.imageUrl, "https://example.test/japan.webp");
  assert.throws(() => validateAustralianCategoryImages({ bank: "http://example.test/image.webp" }));
});
