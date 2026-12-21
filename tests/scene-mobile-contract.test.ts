import assert from "node:assert/strict";
import test from "node:test";
import type { RawScene } from "../lib/scenes/package";
import { checkMobileContract } from "../lib/scenes/mobile-contract";

const scene = () => ({ id: "fixture", schemaVersion: 4, questions: [{ id: "q", wordIds: ["door"],
  phrasings: [{ role: "first", speaker: "teacher", speed: "normal", ambience: false },
    { role: "review", speaker: "teacher", speed: "fast", ambience: true }] }] });
const check = (value: unknown) => checkMobileContract(value as RawScene);

test("schema 4 accepts role and word ID shapes needed by both decoders", () => {
  check(scene());
  const noWords = scene(); noWords.questions[0].wordIds = []; check(noWords);
  const spoken = scene(); Object.assign(spoken.questions[0].phrasings[0], { text: "hello", voice: "test", audio: "clip.mp3" }); check(spoken);
  const silent = scene(); Object.assign(silent.questions[0].phrasings[0], { text: null, voice: null, audio: null }); check(silent);
  const legacy = { schemaVersion: 3 }; check(legacy);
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
