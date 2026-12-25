// How many new avatars one person can upload (lib/avatar-upload-limit.ts), seen
// through the two edits that take a photo: a person's own avatar and a 合集's.

import assert from "node:assert/strict";
import test from "node:test";
import {
  CollectionAvatarError,
  createCollectionAvatarModule,
} from "../lib/atlas/collection-avatar-core";
import { limitAvatarUpload } from "../lib/avatar-upload-limit";
import { createProfileEditModule, ProfileEditError } from "../lib/profile/profile-edit-core";
import type { RateResult, RateRule } from "../lib/ratelimit";
import { memoryLimiter } from "./helpers/memory-limiter";

const photo = { bytes: new Uint8Array([1]), mimeType: "image/jpeg", size: 1 };

/** Both edits over one limiter. `work` lists every step that costs or changes something. */
function avatars(hit?: (rule: RateRule) => Promise<RateResult>) {
  const clock = { seconds: 0 };
  const work: string[] = [];
  const limiter = hit ?? memoryLimiter(clock);
  const limitUpload = (userId: string) => limitAvatarUpload(userId, limiter);
  const profile = createProfileEditModule({
    limitUpload,
    moderateText: () => [],
    async processImage(bytes) { work.push("process"); return bytes; },
    async moderateImage() { work.push("check"); return "accepted"; },
    async uploadImage() { work.push("upload"); return "https://img.example/a.webp"; },
    async persist() { work.push("save"); },
    async read() {
      return { username: "TJ1", nickname: null, avatar: "face", bio: null, publishedCount: 0, saveCount: 0 };
    },
    async mirror() {},
    async cleanupImages() {},
    reportRepairableFailure() {},
  });
  const collection = createCollectionAvatarModule({
    limitUpload,
    async readOwned(_userId, collectionId) {
      return collectionId === "someone-else's" ? null : { avatarPath: null, avatarColor: null };
    },
    async processImage(bytes) { work.push("process"); return { bytes, color: "#4a7096" }; },
    async moderateImage() { work.push("check"); return "accepted"; },
    async uploadImage() { work.push("upload"); return "c/new.webp"; },
    async persist() { work.push("save"); return true; },
    async previewImage(path) { return path; },
    async removeImage() {},
    reportRepairableFailure() {},
  });
  return {
    clock,
    work,
    own: (userId: string, image = photo) => profile.edit(userId, { nickname: "Mika", bio: "", image }),
    words: (userId: string) => profile.edit(userId, { nickname: "Mika", bio: "", avatar: "face" }),
    collection: (userId: string, id = "c1", image = photo) => collection.replace(userId, id, image),
  };
}

const refused = (code: string, status: number, retryAfterSeconds?: number) => (error: unknown) => {
  assert.ok(error instanceof ProfileEditError || error instanceof CollectionAvatarError, String(error));
  assert.deepEqual(
    { code: error.code, status: error.status, retryAfterSeconds: error.retryAfterSeconds },
    { code, status, retryAfterSeconds },
  );
  return true;
};

test("a person's own avatar and their collections' share one allowance a minute", async () => {
  const site = avatars();
  for (let i = 0; i < 5; i++) {
    await site.own("mika");
    await site.collection("mika", `c${i}`);
  }
  site.clock.seconds = 20;
  site.work.length = 0;
  await assert.rejects(site.own("mika"), refused("rate_limited", 429, 40));
  await assert.rejects(site.collection("mika"), refused("rate_limited", 429, 40));
  assert.deepEqual(site.work, [], "a refused photo is not processed, checked, stored or saved");

  await site.own("ren");
  site.clock.seconds = 60;
  await site.own("mika");
});

test("a person can upload fifty avatars a day, and again the next day", async () => {
  const site = avatars();
  for (let i = 0; i < 50; i++) {
    site.clock.seconds = i * 60;
    await site.own("mika");
  }
  site.clock.seconds = 80_000;
  await assert.rejects(site.own("mika"), refused("rate_limited", 429, 6_400));
  await assert.rejects(site.collection("mika"), refused("rate_limited", 429, 6_400));
  site.clock.seconds = 86_400;
  await site.collection("mika");
});

test("only a photo that will be checked uses the allowance", async () => {
  const site = avatars();
  const gif = { ...photo, mimeType: "image/gif" };
  for (let i = 0; i < 60; i++) {
    await site.words("mika");
    await assert.rejects(site.own("mika", gif), refused("invalid_image", 400));
    await assert.rejects(site.collection("mika", "c1", gif), refused("invalid_image", 400));
    await assert.rejects(site.collection("mika", "someone-else's"), refused("not_found", 404));
  }
  await site.own("mika");

  // And someone over their limit can still change their words.
  for (let i = 0; i < 9; i++) await site.own("mika");
  await assert.rejects(site.own("mika"), refused("rate_limited", 429, 60));
  await site.words("mika");
});

test("when uploads cannot be counted, no photo is checked", async () => {
  for (const broken of [60, 86_400]) {
    const count = memoryLimiter();
    const site = avatars(async (rule) => rule.windowSeconds !== broken ? count(rule) : {
      ok: !rule.failClosed, bucket: rule.bucket, count: 0, limit: rule.limit, retryAfterSeconds: 60, available: false,
    });
    await assert.rejects(site.own("mika"), refused("moderation_unavailable", 503));
    await assert.rejects(site.collection("mika"), refused("moderation_unavailable", 503));
    assert.deepEqual(site.work, []);
    await site.words("mika");
  }
});
