import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import ids from "../data/australian-text-practice-ids.json";
import cues from "../data/australian-legacy-text-cues.json";
import japaneseCues from "../data/japanese-text-practice-cues.json";
import regionalCues from "../data/australian-regional-text-cues.json";
import { legacyCardWord, legacyTextCueUrl } from "../lib/australian-legacy-practice";
import type { CardWord } from "../types";

test("old clients get complete, local text cues while upgraded clients retain the picture", () => {
  for (const lang of ["zh-Hant", "zh-Hans", "ja", "en"] as const) {
    const allCues = { ...cues[lang], ...Object.fromEntries(Object.entries(regionalCues).map(([id, translations]) => [id, translations[lang]])) };
    assert.deepEqual(Object.keys(allCues).sort(), [...ids].sort());
    for (const id of ids) {
      assert.ok(allCues[id as keyof typeof allCues].trim());
      assert.ok(existsSync(`public/practice-cues/p0-v1/${lang}/${id}.png`));
      assert.equal(legacyTextCueUrl("https://tuji.example/api/words", id, "zh-en", lang),
        `https://tuji.example/practice-cues/p0-v1/${lang}/${id}.png`);
      assert.equal(legacyTextCueUrl("https://tuji.example/api/words?textPractice=1", id, "zh-en", lang), undefined);
      if (!Object.hasOwn(japaneseCues, id)) {
        assert.equal(legacyTextCueUrl("https://tuji.example/api/words", id, "zh-ja", lang), undefined);
      }
    }
  }
});

test("Japanese answer-revealing pictures fall back to localized prompts only for legacy clients", () => {
  for (const id of Object.keys(japaneseCues)) {
    for (const lang of ["zh-Hant", "zh-Hans", "ja", "en"] as const) {
      assert.ok(existsSync(`public/practice-cues/p0-japan-v1/${lang}/${id}.png`));
      assert.equal(legacyTextCueUrl("https://tuji.example/api/words", id, "zh-ja", lang),
        `https://tuji.example/practice-cues/p0-japan-v1/${lang}/${id}.png`);
      assert.equal(legacyTextCueUrl("https://tuji.example/api/words?textPractice=1", id, "zh-ja", lang), undefined);
    }
  }
});

test("maglev uses a text cue for legacy Japanese practice and preserves the original for upgraded clients", () => {
  const word = { id: "maglev-train", word: "リニアモーターカー", chinese: "磁浮列車", category: "transportation", imageUrl: "https://img.example/maglev.webp" } as CardWord;
  const legacy = legacyCardWord(word, "https://tuji.example/api/words", "zh-ja", "zh-Hant");
  assert.equal(legacy.imageUrl, "https://tuji.example/practice-cues/p0-japan-v1/zh-Hant/maglev-train.png");
  assert.equal(legacyCardWord(word, "https://tuji.example/api/words?catalogueImages=1", "zh-ja", "zh-Hant").imageUrl, word.imageUrl);
  assert.equal(legacyTextCueUrl("https://tuji.example/api/study/queue", "maglev-train", "zh-ja", "zh-Hant"), "https://tuji.example/practice-cues/p0-japan-v1/zh-Hant/maglev-train.png");
  assert.equal(legacyCardWord(word, "https://tuji.example/api/words?textPractice=1", "zh-ja", "zh-Hant").imageUrl, word.imageUrl);
  assert.equal(legacyCardWord(word, "https://tuji.example/api/words", "zh-en", "zh-Hant").imageUrl, word.imageUrl);
});

test("legacy Australian shelves omit Japan-only entries without deleting searchable records", () => {
  const word = { id: "my-number-card", word: "My Number card", chinese: "個人編號卡", category: "identity-documents", imageUrl: "https://img.example/old.webp" } as CardWord;
  const legacy = legacyCardWord(word, "https://tuji.example/api/words", "zh-en", "zh-Hant");
  assert.equal(legacy.id, word.id);
  assert.equal(legacy.word, word.word);
  assert.equal(legacy.category, "");
  assert.equal(legacy.imageUrl, word.imageUrl);
  assert.equal(legacyCardWord(word, "https://tuji.example/api/words?textPractice=1", "zh-en", "zh-Hant").category, word.category);
  assert.equal(legacyCardWord(word, "https://tuji.example/api/words", "zh-ja", "zh-Hant").category, word.category);
});
