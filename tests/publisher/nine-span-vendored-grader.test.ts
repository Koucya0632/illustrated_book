import assert from "node:assert/strict";
import test from "node:test";
import { clickTranslationBoundaryProblems } from "../../evals/grader/check-example-contract.mjs";

test("vendored skill grader still reports nine spans pending an explicit audit exception", () => {
  const parts = Array.from({ length: 9 }, (_, i) => `word${i}`);
  const tappable = parts.map(() => true);
  const boundary = clickTranslationBoundaryProblems as unknown as (language: string, texts: string[], glosses: boolean[]) => string[];
  assert.ok(boundary("en", parts, tappable).some(issue => issue.includes("too many tappable spans")));
});
