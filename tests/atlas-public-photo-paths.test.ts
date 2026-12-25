// Where a card's public photo can be (lib/atlas/lifecycle-rules.ts): what a
// takedown and a deletion ask storage to remove.

import assert from "node:assert/strict";
import test from "node:test";
import { publicPhotoPaths } from "../lib/atlas/lifecycle-rules";

test("a card's public photo is looked for under both its names and wherever its rows say", () => {
  const card = { id: "id-1", public_slug: "lamp-1", share_image_path: null, image_public_path: null };
  assert.deepEqual(publicPhotoPaths(card).sort(), ["id-1/thumb.webp", "lamp-1/thumb.webp"]);
  assert.deepEqual(publicPhotoPaths({ ...card, public_slug: null }), ["id-1/thumb.webp"]);
  assert.deepEqual(
    publicPhotoPaths({ ...card, share_image_path: "old/a.webp", image_public_path: "old/b.webp" }).sort(),
    ["id-1/thumb.webp", "lamp-1/thumb.webp", "old/a.webp", "old/b.webp"],
  );
  // Each once: both rows normally name the same object.
  assert.equal(publicPhotoPaths({ ...card, share_image_path: "lamp-1/thumb.webp", image_public_path: "lamp-1/thumb.webp" }).length, 2);
});
