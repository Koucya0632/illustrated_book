// Deleting a card, its photo, or everything an account has: the rows, and what
// they leave in storage for the caller to remove.
//
// No "server-only" and no storage import: the database handle comes in, so the
// throwaway-Postgres suite runs it for real (tests/atlas-publication-postgres
// .test.ts). lib/atlas-db.ts wires the pooled one.

import type postgres from "postgres";
import { publicPhotoPaths, type PublicPhotoNames } from "./lifecycle-rules";

type Sql = postgres.Sql;

export interface AtlasStorageCleanupPaths {
  privatePaths: string[];
  publicPaths: string[];
}

export async function storagePathsForUser(
  sql: Sql,
  userId: string,
): Promise<AtlasStorageCleanupPaths> {
  const privateRows = await sql<{ original_path: string; thumb_path: string; recognition_path: string }[]>`
    SELECT original_path, thumb_path, recognition_path
    FROM user_atlas_images
    WHERE user_id = ${userId}::uuid
  `;
  // Only cards that were ever submitted, which is what gives one its slug: an
  // account can hold thousands that never had a public copy to look for.
  const submitted = await sql<PublicPhotoNames[]>`
    SELECT i.id, i.public_slug, i.share_image_path, pi.image_public_path
    FROM user_atlas_items i
    LEFT JOIN atlas_public_items pi ON pi.source_item_id = i.id
    WHERE i.user_id = ${userId}::uuid
      AND (i.public_slug IS NOT NULL OR pi.id IS NOT NULL)
  `;
  const collectionAvatarRows = await sql<{ avatar_private_path: string | null }[]>`
    SELECT avatar_private_path
    FROM atlas_collections
    WHERE owner_user_id = ${userId}::uuid
      AND avatar_private_path IS NOT NULL
  `;
  const collectionAvatarPaths = collectionAvatarRows
    .map((row) => row.avatar_private_path)
    .filter((path): path is string => Boolean(path));
  return {
    privatePaths: privateRows.flatMap((row) => [
      row.original_path,
      row.thumb_path,
      row.recognition_path,
    ]).concat(
      collectionAvatarPaths.filter((path) => !path.startsWith("collections/")),
    ),
    publicPaths: [...new Set(submitted.flatMap(publicPhotoPaths))]
      .concat(collectionAvatarPaths.filter((path) => path.startsWith("collections/"))),
  };
}

export async function deleteImageCascade(
  sql: Sql,
  userId: string,
  imageId: string,
): Promise<AtlasStorageCleanupPaths | null> {
  return sql.begin(async (tx) => {
    // The photo, then its cards, in the order the cascade takes them. Locked, so
    // a card going public right now is either seen here with its public photo,
    // or finds itself gone and has that copy deleted.
    const [image] = await tx<{ original_path: string; thumb_path: string; recognition_path: string }[]>`
      SELECT original_path, thumb_path, recognition_path
      FROM user_atlas_images
      WHERE user_id = ${userId}::uuid
        AND id = ${imageId}::uuid
        AND deleted_at IS NULL
      FOR UPDATE
    `;
    if (!image) return null;
    const submitted = await tx<PublicPhotoNames[]>`
      SELECT i.id, i.public_slug, i.share_image_path, pi.image_public_path
      FROM user_atlas_items i
      LEFT JOIN atlas_public_items pi ON pi.source_item_id = i.id
      WHERE i.user_id = ${userId}::uuid
        AND i.image_id = ${imageId}::uuid
        AND (i.public_slug IS NOT NULL OR pi.id IS NOT NULL)
      FOR UPDATE OF i
    `;
    await tx`
      DELETE FROM user_atlas_study_logs
      WHERE user_id = ${userId}::uuid
        AND image_id = ${imageId}::uuid
    `;
    await tx`
      DELETE FROM user_atlas_images
      WHERE user_id = ${userId}::uuid
        AND id = ${imageId}::uuid
    `;
    return {
      privatePaths: [image.original_path, image.thumb_path, image.recognition_path],
      publicPaths: [...new Set(submitted.flatMap(publicPhotoPaths))],
    };
  });
}

export async function deleteItemCascade(
  sql: Sql,
  userId: string,
  itemId: string,
): Promise<AtlasStorageCleanupPaths | null> {
  const rows = await sql<{ image_id: string }[]>`
    SELECT image_id
    FROM user_atlas_items
    WHERE user_id = ${userId}::uuid
      AND id = ${itemId}::uuid
      AND deleted_at IS NULL
    LIMIT 1
  `;
  const item = rows[0];
  if (!item) return null;
  return deleteImageCascade(sql, userId, item.image_id);
}
