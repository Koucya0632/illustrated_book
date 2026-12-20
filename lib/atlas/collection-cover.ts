// The picture a 合集 card shows, once for every query that draws one: the
// public feeds and search, the author's page, saved 合集, the owner's own list
// and the admin queue (lib/atlas-db.ts).
//
// No "server-only": the throwaway-Postgres suite runs this fragment for real
// (tests/atlas-publication-postgres.test.ts).

import type postgres from "postgres";

type Sql = postgres.Sql | postgres.TransactionSql;

/**
 * The cover path, for a query that names the 合集 `c` and joins its chosen
 * cover as `cover` (LEFT JOIN atlas_public_items cover ON cover.id =
 * c.cover_public_item_id): the chosen cover, else the first member's photo.
 *
 * Only a photo still on 物見 counts, for both. A takedown, a reject and a
 * report escalation hide the public row but keep its image path
 * (lib/atlas/publication.ts), and nothing clears a 合集's chosen cover.
 */
export const collectionCoverPath = (sql: Sql) => sql`COALESCE(
    CASE WHEN cover.review_status = 'approved' THEN cover.image_public_path END,
    (SELECT pi.image_public_path FROM atlas_collection_items ci
       JOIN atlas_public_items pi ON pi.id = ci.public_item_id AND pi.review_status = 'approved'
      WHERE ci.collection_id = c.id ORDER BY ci.position ASC LIMIT 1)
  )`;
