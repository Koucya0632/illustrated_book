import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import WordCard from "../components/WordCard";
import type { CardWord } from "../types";

const base = { id: "fixture", word: "glass-bottom boat", chinese: "玻璃底船", imageUrl: "/fixture.webp", category: "transportation", pronunciation: "" } as CardWord;

test("word cards retain complete spaced, unspaced and Japanese headwords in a wrapping link", () => {
  for (const word of ["glass-bottom boat", "aVeryLongUnbrokenHeadword", "グラスボート"]) {
    const html = renderToStaticMarkup(React.createElement(WordCard, { word: { ...base, word } }));
    const heading = html.match(/<h3 class="([^"]+)">([^<]+)<\/h3>/);
    assert.ok(heading);
    assert.equal(heading[2], word);
    assert.match(heading[1], /\bbreak-words\b/);
    assert.doesNotMatch(heading[1], /\btruncate\b/);
    assert.match(html, /<a class="min-w-0" href="\/word\/fixture"><h3/);
    assert.match(html, /object-cover/);
    assert.match(html, /src="\/fixture.webp"/);
  }
});
