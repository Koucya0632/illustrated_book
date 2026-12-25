// The 物見 lifecycle's rules, once (lib/atlas/publication.ts applies them).
//
// What an author may do with their own item or 合集 depends only on where it
// sits in review. These are the same sets iOS `AtlasReviewStatus.canSubmit` /
// `canWithdraw` draw buttons from; the server enforces them, because the client
// is not the enforcement point.
//
//   - Submit from draft / rejected / withdrawn. Anything in review stays there
//     until it is decided, so an item reports pulled back (pending_review) is
//     not the author's to put back up.
//   - Withdraw only what is live (approved). A takedown is moderation's and final.
//
// No I/O: tests and every caller ask these directly.

import type { AtlasCollectionReviewStatus, AtlasReviewStatus } from "./types";

type Status = AtlasReviewStatus | AtlasCollectionReviewStatus | string;

const SUBMITTABLE = new Set<Status>(["draft", "rejected", "withdrawn"]);

/** The author may hand it to the gate (item or 合集). */
export function canSubmit(status: Status): boolean {
  return SUBMITTABLE.has(status);
}

/** The author may take it off 物見 (item or 合集). */
export function canWithdraw(status: Status): boolean {
  return status === "approved";
}

/** Moderation removed it for good. */
export function isFinal(status: Status): boolean {
  return status === "takedown";
}

/** Where a card's photo sits in the public bucket, for the name it is published under (its slug, or its id). */
export function shareImagePath(publicItemId: string): string {
  return `${publicItemId}/thumb.webp`;
}

export interface PublicPhotoNames {
  id: string;
  public_slug: string | null;
  share_image_path: string | null;
  image_public_path: string | null;
}

/**
 * Every path a card's photo can have in the public bucket: what its rows name,
 * and both names a copy is made under. A rename, or a copy for a 合集 after one
 * of its own, leaves an object no row names any more.
 */
export function publicPhotoPaths(card: PublicPhotoNames): string[] {
  const paths = [
    card.image_public_path,
    card.share_image_path,
    card.public_slug && shareImagePath(card.public_slug),
    shareImagePath(card.id),
  ];
  return [...new Set(paths.filter((path): path is string => Boolean(path)))];
}

/** The words on a card: every name its author can type (the capture confirm), and its note. */
export interface CardWords {
  lemma: string;
  display_zh_hant: string | null;
  display_ja: string | null;
  display_en: string | null;
  note_zh_hant: string | null;
}

/** What the machine gate reads on an item besides the photo. 物見 shows a ja/en reader the ja/en name. */
export function screenedText(item: CardWords): (string | null)[] {
  return [item.lemma, item.display_zh_hant, item.display_ja, item.display_en, item.note_zh_hant];
}

/** Those words as one value: what an admin's page showed, sent back with their approval. */
export function wordsShown(item: CardWords): string {
  return JSON.stringify(screenedText(item));
}

/** The words on a 合集 itself; its cards are screened on their own. */
export interface CollectionWords {
  title: string;
  description: string | null;
}

/** What the text gate reads of a 合集. */
export function collectionText(collection: CollectionWords): (string | null)[] {
  return [collection.title, collection.description];
}

/** `wordsShown` for a 合集. */
export function collectionWordsShown(collection: CollectionWords): string {
  return JSON.stringify(collectionText(collection));
}

/**
 * The gate's verdict still speaks for the item: nobody has decided it since it
 * was handed over, and it says what the gate read.
 *
 * 補充 may fill a name nobody typed meanwhile — an empty one, or the lemma
 * standing in for the Chinese name (`needsChineseName`). Under the same confirm
 * that is all that can have written there; another confirm may have typed it.
 */
export function verdictStands(
  screened: CardWords & { selected_candidate_id: string | null },
  now: CardWords & { selected_candidate_id: string | null; review_status: Status },
): boolean {
  if (now.review_status !== "pending_auto" || now.lemma !== screened.lemma) return false;
  const sameConfirm = now.selected_candidate_id === screened.selected_candidate_id;
  const read = screenedText(screened);
  return screenedText(now).every(
    (text, i) => text === read[i] || (sameConfirm && (read[i] === null || read[i] === screened.lemma)),
  );
}

/** The 景點 a public row shows its card at: only while shared and not taken off that spot. */
export function sharedSpotOf(item: {
  spot_id?: string | null;
  spot_shared?: boolean | null;
  spot_share_revoked?: string | null;
}): string | null {
  const spot = item.spot_id ?? null;
  return spot && item.spot_shared && item.spot_share_revoked !== spot ? spot : null;
}
