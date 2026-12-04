// Pins that an example's pre-generated clips reach the reader: from
// word_example_media, through the cached catalogue, to the play button.
//
// WHY THIS EXISTS: this fix was first deployed by hand from a branch that never
// reached main (2026-11-28), so the next deploy from main would have dropped it
// with every test green.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const source = read("lib/data.ts");
const file = ts.createSourceFile("data.ts", source, ts.ScriptTarget.Latest, true);

function rowToWord(row: Record<string, unknown>) {
  const text = ["parseJsonbColumn", "rowToWord"]
    .map((name) => {
      const fn = file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === name);
      assert(fn, `${name} is gone from lib/data.ts`);
      return fn.getText(file);
    })
    .join("\n");
  const js = ts.transpileModule(text, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  return new Function("primaryChinese", `${js}\nreturn rowToWord`)(() => "")(row).word;
}

const row = (examples: unknown) => ({
  id: "lamp", word: "lamp", also_known_as: [], collocations: [], tags: [],
  definitions: [], relations: [], forms: [], audio_by_locale: null, localized_texts: null, examples,
});
const example = (audio_by_locale: Record<string, string> | null) => ({
  sentence: "Turn on the lamp.", cefr_level: "A1", sort_order: 0, translations: { zh: "打開檯燈。" }, audio_by_locale,
});

test("an example carries its clips by locale, and none when it has none", () => {
  const clips = { "en-US": "https://x.invalid/us.mp3", "ja-JP": "https://x.invalid/ja.mp3" };
  const word = rowToWord(row([example(clips), example(null), example({})]));
  assert.deepEqual(word.examples.map((e: { audioUrls?: unknown }) => e.audioUrls), [clips, undefined, undefined]);
  // postgres-js may hand the column over as a string.
  assert.deepEqual(rowToWord(row(JSON.stringify([example(clips)]))).examples[0].audioUrls, clips);
  const jaOnly = { "ja-JP": clips["ja-JP"] };
  const japaneseOnlyWord = rowToWord({ ...row([example(jaOnly)]), audio_by_locale: jaOnly });
  assert.deepEqual(japaneseOnlyWord.audioUrls, jaOnly);
  assert.deepEqual(japaneseOnlyWord.examples[0].audioUrls, jaOnly);
});

test("the catalogue query reads each example's own clips", () => {
  assert.match(
    source,
    /'audio_by_locale', \(SELECT jsonb_object_agg\(m\.locale, m\.url\) FROM word_example_media m WHERE m\.example_id = e\.id\)/,
  );
});

test("the word page binds pronunciation to the language of the rendered word and examples", () => {
  const page = read("app/word/[id]/page.tsx");
  assert.match(page, /const wordLanguage = w\.targetLanguage \?\?/);
  assert.match(page, /learningSentence\(ex, wordLanguage\)/);
  assert.match(page, /<PronunciationButton text=\{w\.word\} audioUrls=\{w\.audioUrls\} language=\{wordLanguage\}/);
  assert.match(page, /<PronunciationButton text=\{sentence\} audioUrls=\{ex\.audioUrls\} language=\{wordLanguage\}/);
});
