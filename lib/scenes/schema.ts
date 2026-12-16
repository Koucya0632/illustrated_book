import type postgres from "postgres";

/**
 * 場面 the server publishes (docs/adr/0006 in the parent repo).
 *
 * - `scene_releases` — one row per 場面版本. What a row holds never changes
 *   once it has been published; only its status does. `superseded` means it
 *   can be rolled back to. `retired` means it cannot: it was rolled back
 *   from, or its content has already been published again under a new number.
 * - `scene_index` — the groups the list shows, in order, for each channel, and
 *   the catalogue's number.
 */
export const SCENE_RELEASE_DDL = [
  `CREATE TABLE IF NOT EXISTS scene_releases (
    scene_id TEXT NOT NULL,
    revision INT NOT NULL CHECK (revision >= 1),
    status TEXT NOT NULL CHECK (status IN ('draft', 'published', 'superseded', 'retired')),
    schema_version INT NOT NULL,
    destination TEXT NOT NULL,
    bundled BOOLEAN NOT NULL DEFAULT false,
    package JSONB NOT NULL,
    package_file TEXT NOT NULL,
    restored_from INT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_at TIMESTAMPTZ,
    PRIMARY KEY (scene_id, revision)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS scene_releases_one_published_idx ON scene_releases(scene_id) WHERE status = 'published'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS scene_releases_one_draft_idx ON scene_releases(scene_id) WHERE status = 'draft'`,
  `ALTER TABLE scene_releases ENABLE ROW LEVEL SECURITY`,
  `CREATE TABLE IF NOT EXISTS scene_index (
    channel TEXT PRIMARY KEY CHECK (channel IN ('draft', 'published')),
    groups JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `ALTER TABLE scene_index ENABLE ROW LEVEL SECURITY`,
  // Goes up by one with every change to the channel, so an app can tell an
  // older catalogue (a CDN, another instance) from a newer one.
  `ALTER TABLE scene_index ADD COLUMN IF NOT EXISTS revision INT NOT NULL DEFAULT 0`,
];

export async function migrateSceneReleaseSchema(sql: postgres.Sql): Promise<void> {
  for (const statement of SCENE_RELEASE_DDL) await sql.unsafe(statement);
}
