import assert from "node:assert/strict";
import test from "node:test";
import { resolveSitemap } from "next/dist/build/webpack/loaders/metadata/resolve-route-data";
import { renderSitemap, type SitemapEntry } from "../lib/sitemap";

const entries: SitemapEntry[] = [
  { url: "https://tuji.example", changeFrequency: "weekly", priority: 1 },
  { url: "https://tuji.example/category/kitchen", changeFrequency: "weekly", priority: 0.8 },
  {
    url: "https://tuji.example/word/lamp",
    changeFrequency: "monthly",
    priority: 0.6,
    images: ["https://img.example/lamp.webp"],
  },
  { url: "https://tuji.example/word/quilt", changeFrequency: "monthly", priority: 0.6 },
  { url: "https://tuji.example/terms" },
];

// The sitemap moved from a metadata route to a Route Handler so it can be
// compressed; search engines should see the same XML as before.
test("renderSitemap writes the XML Next's sitemap.ts route wrote", () => {
  assert.equal(renderSitemap(entries), resolveSitemap(entries));
});

test("renderSitemap leaves out the image namespace when no entry has an image", () => {
  const plain = entries.filter((entry) => !entry.images);
  assert.equal(renderSitemap(plain), resolveSitemap(plain));
  assert.doesNotMatch(renderSitemap(plain), /xmlns:image/);
});
