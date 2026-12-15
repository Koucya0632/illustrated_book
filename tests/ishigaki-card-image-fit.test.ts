import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import WordCard from "../components/WordCard";
import { ishigakiImageFit } from "../lib/travel/japan/ishigaki-image-fit";
import type { CardWord } from "../types";

const images = [
  ["snorkel", "https://img.nexflow.team/word-images/japan/travel-okinawa-01/snorkel/0021a5eb2e2f9ef065c3787c4ab44672ad91a1b060787c80e5ca4e96f81574ca.webp"],
  ["life-jacket", "https://img.nexflow.team/word-images/japan/travel-okinawa-01/life-jacket/3f0152484b0806fea07ab38f35ba7dabab02cc30e891f42980ae3b2365eebfad.webp"],
  ["bronze-statue", "https://img.nexflow.team/word-images/travel-tokyo/bronze-statue-476fab44aca18240da11.webp"],
];

test("reviewed image identity opts in only for Ishigaki and preserves card links", () => {
  for (const [id,imageUrl] of images) {
    const word={id,word:id,chinese:"詞義",imageUrl,category:"nature",pronunciation:""} as CardWord;
    const contained=renderToStaticMarkup(React.createElement(WordCard,{word,imageFit:ishigakiImageFit("ishigaki",imageUrl)}));
    const defaultCard=renderToStaticMarkup(React.createElement(WordCard,{word}));
    assert.match(contained,/\bobject-contain\b/);assert.doesNotMatch(contained,/\bobject-cover\b/);
    assert.match(defaultCard,/\bobject-cover\b/);
    assert.match(contained,new RegExp(`href="/word/${id}"`));
    assert.ok(contained.includes(`src="${imageUrl}"`));assert.match(contained,/height:120px/);
    assert.equal(ishigakiImageFit("naha",imageUrl),"cover");
    assert.equal(ishigakiImageFit("ishigaki",`${imageUrl}?new`),"cover");
    assert.equal(ishigakiImageFit("ishigaki",imageUrl.replace("img.nexflow.team", "other.example")),"cover");
  }
  assert.equal(ishigakiImageFit("ishigaki",undefined),"cover");
  assert.equal(ishigakiImageFit("ishigaki","https://img.nexflow.team/word-images/new-version.webp"),"cover");
});
