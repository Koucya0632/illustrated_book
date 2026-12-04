import assert from "node:assert/strict";
import test from "node:test";
import { playClip } from "../lib/speech";

test("switching from a Japanese clip to missing English audio stops the prior clip", async (t) => {
  const spoken: { text: string; lang?: string }[] = [];
  const clips: Clip[] = [];

  class Clip {
    paused = false;
    fail?: () => void;
    reject?: (error: Error) => void;

    constructor(readonly url: string) {
      clips.push(this);
    }

    pause() {
      this.paused = true;
    }

    addEventListener(event: string, callback: () => void) {
      assert.equal(event, "error");
      this.fail = callback;
    }

    play() {
      return new Promise<void>((_resolve, reject) => {
        this.reject = reject;
      });
    }
  }

  const browser: {
    speechSynthesis?: { cancel(): void; getVoices(): never[]; speak(utterance: { text: string; lang?: string }): void };
  } = {};
  const globals = {
    window: browser,
    Audio: Clip,
    SpeechSynthesisUtterance: class {
      constructor(readonly text: string) {}
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }

  playClip("/japanese.mp3", "日本語。", "ja-JP");
  playClip(undefined, "English.", "en-US");
  assert.equal(clips[0].paused, true);
  assert.equal(spoken.length, 0);

  browser.speechSynthesis = {
    cancel() {},
    getVoices: () => [],
    speak: (utterance) => spoken.push({ text: utterance.text, lang: utterance.lang }),
  };
  playClip("/japanese.mp3", "日本語。", "ja-JP");
  playClip(undefined, "English.", "en-US");
  assert.equal(clips[1].paused, true);
  clips[1].fail?.();
  clips[1].reject?.(new Error("Delayed clip failure"));
  await Promise.resolve();
  assert.deepEqual(spoken, [{ text: "English.", lang: "en-US" }]);
  assert.deepEqual(clips.map((clip) => clip.url), ["/japanese.mp3", "/japanese.mp3"]);
});
