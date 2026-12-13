import assert from "node:assert/strict";
import test from "node:test";
import ids from "../data/australian-text-practice-ids.json";
import { australianTextPracticeCue, hasDedicatedTextPracticeCue, usesAustralianTextPractice, usesTextPractice, textPracticeCue } from "../lib/australian-text-practice";
import japaneseCues from "../data/japanese-text-practice-cues.json";
import regionalCues from "../data/australian-regional-text-cues.json";

test("detail-only pictures use text practice only in the Australian direction", () => {
  assert.equal(ids.length, 33);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) {
    assert.equal(usesAustralianTextPractice(id, "zh-en"), true, id);
    assert.equal(usesAustralianTextPractice(id, "zh-ja"), false, id);
  }
  assert.equal(usesAustralianTextPractice("passport", "zh-en"), false);
  for (const id of ["departure-board", "stop-sign", "taxi-stand"]) {
    assert.equal(usesAustralianTextPractice(id, "zh-en"), true, id);
  }
});

test("Japanese school and transport pictures use non-answer text cues, without changing other Japanese words", () => {
  const answers = { "class-journal": "学級日誌", "class-timetable": "時間割", "report-card": "通知表", "school-communication-notebook": "連絡帳", "subway": "地下鉄", "maglev-train": "リニアモーターカー" };
  assert.deepEqual(Object.keys(japaneseCues).sort(), Object.keys(answers).sort());
  for (const [id, answer] of Object.entries(answers)) {
    assert.equal(usesTextPractice(id, "zh-ja"), true);
    assert.equal(hasDedicatedTextPracticeCue(id, "zh-ja"), true);
    assert.ok(!textPracticeCue(id, "zh-ja", "ja", answer).includes(answer));
    assert.ok(textPracticeCue(id, "zh-ja", "zh-Hant", "").length);
  }
  assert.equal(usesTextPractice("test-paper", "zh-ja"), false);
  assert.equal(usesTextPractice("subway", "zh-en"), false);
  assert.equal(usesTextPractice("maglev-train", "zh-en"), false);
  assert.match(textPracticeCue("maglev-train", "zh-ja", "ja", ""), /磁力/);
  assert.doesNotMatch(textPracticeCue("maglev-train", "zh-ja", "ja", ""), /新幹線|リニア/);
});

test("English practice cues do not present Japanese-only context as Australian", () => {
  const original = "A Japanese domestic postal service.";
  assert.equal(australianTextPracticeCue("express-mail", "zh-en", "en", original), "A postal service for faster delivery of mail.");
  assert.equal(australianTextPracticeCue("express-mail", "zh-ja", "en", original), original);
  assert.equal(australianTextPracticeCue("express-mail", "zh-en", "ja", "速達"), "手紙などの郵便物を通常より速く届ける郵便サービス。");
  assert.equal(australianTextPracticeCue("cash-card", "zh-en", "en", "A bank card."), "A bank card.");
});

test("regional picture prompts have descriptive cues rather than their English answers", () => {
  const answers: Record<string, string> = {
    "tax-file-number": "tax file number", "proof-of-enrolment": "proof of enrolment",
    "student-portal": "student portal", "route-map": "route map", "student-id-card": "student ID card",
    "student-services-desk": "student services desk", "superannuation": "superannuation", "transit-ic-card": "Opal card",
    "orientation": "orientation",
  };
  assert.deepEqual(Object.keys(regionalCues).sort(), Object.keys(answers).sort());
  for (const [id, answer] of Object.entries(answers)) {
    assert.equal(usesTextPractice(id, "zh-en"), true);
    assert.equal(hasDedicatedTextPracticeCue(id, "zh-en"), true);
    const en = textPracticeCue(id, "zh-en", "en", answer);
    assert.ok(en.length > 0 && !en.toLowerCase().includes(answer.toLowerCase()), id);
    for (const lang of ["zh-Hant", "zh-Hans", "ja"] as const) {
      assert.ok(textPracticeCue(id, "zh-en", lang, "").length > 0, `${id} ${lang}`);
    }
  }
  assert.ok(!textPracticeCue("transit-ic-card", "zh-en", "zh-Hant", "").includes("Opal"));
  assert.equal(usesTextPractice("orientation", "zh-ja"), false);
  assert.match(textPracticeCue("transit-ic-card", "zh-en", "en", ""), /selected.*New South Wales/);
  assert.equal(hasDedicatedTextPracticeCue("stop-sign", "zh-en"), false);
});
