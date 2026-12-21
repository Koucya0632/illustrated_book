import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import type { RawScene } from "../lib/scenes/package";
import { checkMobileContract } from "../lib/scenes/mobile-contract";

const localized = () => ({ "zh-Hant": "文", "zh-Hans": "文", en: "text" });
const scene = () => ({ id: "fixture", schemaVersion: 4, audience: { primary: "student", also: ["travel"] }, questions: [{ id: "q", kind: "listening", goal: localized(), explanation: localized(),
  choices: [{ id: "a", text: localized(), correct: true }], response: { text: "OK" }, wordIds: ["door"],
  phrasings: [{ id: "q.p1", role: "first", speaker: "teacher", speed: "normal", ambience: false },
    { id: "q.p2", role: "review", speaker: "teacher", speed: "fast", ambience: true }] }] });
const check = (value: unknown) => checkMobileContract(value as RawScene);

test("schema 4 accepts role and word ID shapes needed by both decoders", () => {
  check(scene());
  const noWords = scene(); noWords.questions[0].wordIds = []; check(noWords);
  const spoken = scene(); Object.assign(spoken.questions[0].phrasings[0], { text: "hello", voice: "test", audio: "clip.mp3" }); check(spoken);
  const silent = scene(); Object.assign(silent.questions[0].phrasings[0], { text: null, voice: null, audio: null }); check(silent);
  const legacy = { schemaVersion: 3, questions: [] }; check(legacy);
});

test("schema 4 rejects audience and phrasing IDs the mobile decoders cannot read", () => {
  const edits: ((value: any) => void)[] = [
    s => { delete s.audience; }, s => { s.audience = null; }, s => { s.audience = {}; },
    s => { s.audience.primary = "unknown"; }, s => { s.audience.also = null; },
    s => { s.audience.also = ["unknown"]; }, s => { delete s.questions[0].id; },
    s => { s.questions[0].id = null; }, s => { delete s.questions[0].phrasings[0].id; },
    s => { s.questions[0].phrasings[0].id = 1; },
  ];
  for (const edit of edits) { const value = scene(); edit(value); assert.throws(() => check(value)); }
  const withoutAlso = scene(); delete (withoutAlso.audience as { also?: string[] }).also; check(withoutAlso);
});

test("schema 4 rejects missing or malformed word IDs and phrasing roles", () => {
  const edits: ((q: any) => void)[] = [
    q => { delete q.wordIds; }, q => { q.wordIds = null; }, q => { q.wordIds = [1]; },
    q => { delete q.phrasings[0].role; }, q => { q.phrasings[0].role = "other"; },
    q => { q.phrasings[0].role = "review"; }, q => { q.phrasings = []; },
    q => { q.phrasings = [null]; },
    q => { delete q.phrasings[0].speaker; }, q => { q.phrasings[0].speaker = "unknown"; },
    q => { delete q.phrasings[0].speed; }, q => { q.phrasings[0].speed = "slow"; },
    q => { delete q.phrasings[0].ambience; }, q => { q.phrasings[0].ambience = "false"; },
    q => { q.phrasings[0].text = "hello"; }, q => { q.phrasings[0].voice = "test"; },
    q => { q.phrasings[0].audio = "clip.mp3"; },
  ];
  for (const edit of edits) { const value = scene(); edit(value.questions[0]); assert.throws(() => check(value)); }
});


test("schema 4 rejects question fields both mobile decoders require", () => {
  const edits: ((q: any) => void)[] = [
    q => { delete q.kind; }, q => { q.kind = "other"; },
    q => { delete q.goal; }, q => { delete q.goal["zh-Hant"]; }, q => { q.goal.en = 3; },
    q => { delete q.explanation; }, q => { q.explanation["zh-Hans"] = null; },
    q => { delete q.choices; }, q => { q.choices = null; }, q => { q.choices = [null]; },
    q => { delete q.choices[0].id; }, q => { q.choices[0].correct = "true"; },
    q => { delete q.choices[0].text["zh-Hant"]; },
  ];
  for (const edit of edits) { const value = scene(); edit(value.questions[0]); assert.throws(() => check(value)); }
  const withoutEnglish = scene(); delete (withoutEnglish.questions[0].goal as { en?: string }).en; check(withoutEnglish);
});


test("schema 4 requires a decodable response and paired voice and audio", () => {
  const edits: ((q: any) => void)[] = [
    q => { delete q.response; }, q => { q.response = null; }, q => { q.response = {}; },
    q => { q.response.text = 123; }, q => { q.response.text = " "; },
    q => { q.response.audio = "clip.mp3"; }, q => { q.response.voice = "voice"; },
    q => { q.response.audio = 1; q.response.voice = "voice"; },
    q => { q.response = { action: { "zh-Hant": "做", "zh-Hans": "做" }, text: "OK" }; },
    q => { q.response = { action: { "zh-Hant": "", "zh-Hans": "做" } }; },
    q => { q.response = { action: { "zh-Hant": "做", "zh-Hans": "做" }, audio: "a", voice: "b" }; },
    q => { q.response = { answer: { "zh-Hant": "做", "zh-Hans": "做" }, action: { "zh-Hant": "做", "zh-Hans": "做" } }; },
  ];
  for (const edit of edits) { const value = scene(); edit(value.questions[0]); assert.throws(() => check(value)); }
  const voiced = scene(); Object.assign(voiced.questions[0].response, { audio: "clip.mp3", voice: "voice" }); check(voiced);
  const action = scene(); (action.questions[0] as any).response = { action: localized() }; check(action);
  const answer = scene(); (answer.questions[0] as any).response = { answer: localized() }; check(answer);
});


test("schema 3 requires the word ID array used by both mobile decoders", () => {
  for (const words of [undefined, null, "word", [1]]) {
    assert.throws(() => check({ schemaVersion: 3, questions: [{ id: "q", wordIds: words }] }), /schema 3.*wordIds/);
  }
  check({ schemaVersion: 3, questions: [{ id: "q", wordIds: [] }] });
  check({ schemaVersion: 3, questions: [{ id: "q", wordIds: ["door"] }] });
  check({ schemaVersion: 99 });
});


test("bundled schema 3 convenience-store fixture meets the word ID shape", () => {
  const fixture = JSON.parse(readFileSync("tests/fixtures/scenes/konbini-checkout.json", "utf8"));
  assert.equal(fixture.schemaVersion, 3);
  assert.equal(fixture.questions.length, 6);
  check(fixture);
});
