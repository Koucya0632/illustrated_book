// Submit a collection for review. Like the item publish route, this is a
// *submission*: the text gate (title + description) may auto-publish it or send
// it to the human queue. A collection must have at least one member first.

import { NextResponse } from "next/server";
import { communityWriteRefusal } from "@/lib/atlas/community-gate";
import { getCurrentUserId } from "@/lib/current-user";
import { getOwnedAtlasCollection } from "@/lib/atlas-db";
import { canSubmit } from "@/lib/atlas/lifecycle-rules";
import { submitMembers } from "@/lib/atlas/collection-membership";
import { atlasPublication } from "@/lib/atlas/publication-live";
import { submissionLimitResponse } from "@/lib/atlas/submission-limit";
import { publishAtlasShareImage, removeAtlasPublicObjects } from "@/lib/atlas/storage";
import { isUuid } from "@/lib/http/ids";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(_req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const userId = await getCurrentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const membershipRefusal = await communityWriteRefusal(userId);
  if (membershipRefusal) return membershipRefusal;
  if (!isUuid(params.id)) return NextResponse.json({ error: "not found" }, { status: 404 });

  // Repeat offenders lose publishing (docs/COMMUNITY_ATLAS_PLAN.md §5.5).
  const publication = atlasPublication();
  if (await publication.isAuthorRestricted(userId)) {
    return NextResponse.json(
      { error: "publishing_restricted", message: "你的帳號目前無法公開內容。" },
      { status: 403, headers: { "Cache-Control": "private, no-store" } },
    );
  }

  const owned = await getOwnedAtlasCollection(params.id, userId);
  if (!owned) return NextResponse.json({ error: "not found" }, { status: 404 });
  // A moderation takedown is not re-submittable, and a 合集 in review — or one
  // reports pulled back — waits for its decision. The client hides the button;
  // this is what actually stops a plain POST from re-publishing it.
  if (owned.collection.review_status === "takedown") {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  if (!canSubmit(owned.collection.review_status)) {
    return NextResponse.json({ error: "not_submittable" }, { status: 409, headers: { "Cache-Control": "private, no-store" } });
  }
  const items = owned.members;
  if (items.length === 0) {
    return NextResponse.json(
      { error: "empty_collection", message: "合集至少要有一個項目才能公開。" },
      { status: 400, headers: { "Cache-Control": "private, no-store" } },
    );
  }

  const unpublishedMembers = owned.members.filter((member) => !member.public_item_id);
  const submitted = await submitMembers(unpublishedMembers, (itemId) =>
    publication.submit(userId, itemId, { deferPublication: true }),
  );
  if (!submitted.ok) return submissionLimitResponse(submitted)!;
  const { problemItemIds } = submitted;

  if (problemItemIds.length === 0) {
    const uploaded: Array<{ itemId: string; path: string }> = [];
    let uploadingItemId: string | null = null;
    try {
      for (const member of unpublishedMembers) {
        uploadingItemId = member.id;
        const image = await publishAtlasShareImage({
          publicItemId: member.id,
          privateThumbPath: member.thumb_path,
        });
        uploaded.push({ itemId: member.id, path: image.path });
      }
      for (const image of uploaded) {
        const prepared = await publication.prepareForCollection(image.itemId, image.path);
        if (!prepared) problemItemIds.push(image.itemId);
      }
    } catch {
      if (uploadingItemId) problemItemIds.push(uploadingItemId);
      await removeAtlasPublicObjects(uploaded.map((image) => image.path)).catch(() => {});
    }
  }

  // Text gate: clean submissions publish immediately, risky ones wait for a human.
  const outcome = await publication.submitCollection(params.id);
  if (!outcome.ok) {
    // Decided or deleted while its cards were being screened.
    return outcome.reason === "not_found"
      ? NextResponse.json({ error: "not found" }, { status: 404 })
      : NextResponse.json({ error: "not_submittable" }, { status: 409, headers: { "Cache-Control": "private, no-store" } });
  }

  return NextResponse.json(
    {
      collection: { ...owned.collection, review_status: outcome.reviewStatus },
      moderation: {
        reviewStatus: outcome.reviewStatus,
        published: outcome.published,
        categories: outcome.categories,
        unpublishedItemCount: unpublishedMembers.length,
        problemItemIds,
      },
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
