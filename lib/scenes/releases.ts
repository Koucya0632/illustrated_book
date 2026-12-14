// What state each 場面版本 is in, and the moves between them: draft, publish,
// roll back. Only the database is touched here; files are in storage before
// any row names them.

import type postgres from "postgres";
import type { LocalizedText } from "../scene-walk/content";
import { encodePackage, shortCode, withRevision, type ScenePackage } from "./package";

/** Formats some released app can play. A new 題型 is added here when its app version is out. */
export const PUBLISHABLE_SCHEMAS = [3];

export interface SceneGroup {
  id: string;
  title: LocalizedText;
  scenes: string[];
}

export interface CatalogScene {
  id: string;
  revision: number;
  schemaVersion: number;
  destination: string;
  /** The 場面檔's name in storage. */
  package: string;
  draft?: true;
}

export interface SceneCatalog {
  groups: SceneGroup[];
  scenes: CatalogScene[];
}

export type SceneChannel = "published" | "draft";

export class SceneReleaseError extends Error {
  constructor(
    readonly code: "wrong_revision" | "wrong_code" | "no_draft" | "unpublishable_schema" | "unlisted" | "nothing_to_roll_back" | "already_imported",
    message: string,
  ) {
    super(message);
    this.name = "SceneReleaseError";
  }
}

type Sql = postgres.Sql;
type Reader = postgres.Sql | postgres.TransactionSql;

/** One change at a time: two terminals publishing must not read the same numbers. */
async function change<T>(sql: Sql, run: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  return await sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('scene_releases'))`;
    return await run(tx);
  }) as T;
}

const json = (tx: postgres.TransactionSql, value: unknown) => tx.json(value as postgres.JSONValue);

async function writeGroups(tx: postgres.TransactionSql, channel: SceneChannel, groups: SceneGroup[]) {
  await tx`INSERT INTO scene_index (channel, groups) VALUES (${channel}, ${json(tx, groups)})
    ON CONFLICT (channel) DO UPDATE SET groups = EXCLUDED.groups, updated_at = now()`;
}

async function insertRelease(tx: postgres.TransactionSql, pkg: ScenePackage,
  row: { status: "draft" | "published"; bundled?: boolean; restoredFrom?: number }): Promise<string> {
  const { scene } = pkg;
  const { file } = encodePackage(pkg);
  await tx`INSERT INTO scene_releases
      (scene_id, revision, status, schema_version, destination, bundled, package, package_file, restored_from, published_at)
    VALUES (${scene.id}, ${scene.revision}, ${row.status}, ${scene.schemaVersion}, ${scene.destination},
      ${row.bundled ?? false}, ${json(tx, pkg)}, ${file}, ${row.restoredFrom ?? null},
      ${row.status === "published" ? tx`now()` : null})`;
  return file;
}

/** The number the next draft must carry. A draft is replaced, so it does not count. */
export async function nextRevision(sql: Reader, sceneId: string): Promise<number> {
  const [row] = await sql<{ last: number | null }[]>`
    SELECT max(revision) AS last FROM scene_releases WHERE scene_id = ${sceneId} AND status <> 'draft'`;
  return (row.last ?? 0) + 1;
}

/** `groups` null leaves the draft channel's groups as they are. */
export async function saveDraft(sql: Sql, pkg: ScenePackage, groups: SceneGroup[] | null): Promise<{ code: string }> {
  const { id, revision } = pkg.scene;
  return await change(sql, async tx => {
    const next = await nextRevision(tx, id);
    if (revision !== next) {
      throw new SceneReleaseError("wrong_revision", `${id}: revision is ${revision}, the next one is ${next}`);
    }
    await tx`DELETE FROM scene_releases WHERE scene_id = ${id} AND status = 'draft'`;
    const file = await insertRelease(tx, pkg, { status: "draft" });
    if (groups) await writeGroups(tx, "draft", groups);
    return { code: shortCode(file) };
  });
}

/** The 場面 the apps were built with, as revision 1. Once only. */
export async function importBundled(sql: Sql, pkgs: ScenePackage[], groups: SceneGroup[]): Promise<void> {
  await change(sql, async tx => {
    const known = await tx<{ scene_id: string }[]>`
      SELECT DISTINCT scene_id FROM scene_releases WHERE scene_id = ANY(${pkgs.map(pkg => pkg.scene.id)})`;
    if (known.length) {
      throw new SceneReleaseError("already_imported", `already in the database: ${known.map(row => row.scene_id).join(", ")}`);
    }
    for (const pkg of pkgs) await insertRelease(tx, pkg, { status: "published", bundled: true });
    await writeGroups(tx, "draft", groups);
    await writeGroups(tx, "published", groups);
  });
}

/** What publishing is about to do to what the apps list. */
export interface PublishChange {
  scenes: { id: string; from: number | null; to: number }[];
  groups: { from: SceneGroup[]; to: SceneGroup[] };
}

/**
 * All of them or none. `code` is what the person saw in the Debug app, so a
 * draft changed since then is refused. The groups go out with them, as the last
 * push had them. `announce` hears what will change once nothing can refuse it.
 */
export async function publishDrafts(sql: Sql, wanted: { id: string; code: string }[],
  announce: (change: PublishChange) => void = () => {}): Promise<void> {
  await change(sql, async tx => {
    const before = await catalogFor(tx, "published");
    for (const { id, code } of wanted) {
      const [draft] = await tx<{ schema_version: number; package_file: string }[]>`
        SELECT schema_version, package_file FROM scene_releases WHERE scene_id = ${id} AND status = 'draft'`;
      if (!draft) throw new SceneReleaseError("no_draft", `${id}: no draft`);
      if (shortCode(draft.package_file) !== code) {
        throw new SceneReleaseError("wrong_code", `${id}: the draft is now ${shortCode(draft.package_file)}, not ${code}`);
      }
      if (!PUBLISHABLE_SCHEMAS.includes(draft.schema_version)) {
        throw new SceneReleaseError("unpublishable_schema", `${id}: no released app plays schema ${draft.schema_version}`);
      }
      await tx`UPDATE scene_releases SET status = 'superseded' WHERE scene_id = ${id} AND status = 'published'`;
      await tx`UPDATE scene_releases SET status = 'published', published_at = now() WHERE scene_id = ${id} AND status = 'draft'`;
    }
    await tx`INSERT INTO scene_index (channel, groups) SELECT 'published', groups FROM scene_index WHERE channel = 'draft'
      ON CONFLICT (channel) DO UPDATE SET groups = EXCLUDED.groups, updated_at = now()`;

    const after = await catalogFor(tx, "published");
    // The last push may have come from a branch that does not have every scene.
    const listed = new Set(after.groups.flatMap(group => group.scenes));
    const unlisted = after.scenes.filter(scene => !listed.has(scene.id)).map(scene => scene.id);
    if (unlisted.length) {
      throw new SceneReleaseError("unlisted",
        `the groups of the last push do not list ${unlisted.join(", ")}; push again from a checkout whose index.json lists every published scene`);
    }
    const revisionIn = (catalog: SceneCatalog, id: string) => catalog.scenes.find(scene => scene.id === id)?.revision;
    announce({
      scenes: wanted.map(({ id }) => ({ id, from: revisionIn(before, id) ?? null, to: revisionIn(after, id)! })),
      groups: { from: before.groups, to: after.groups },
    });
  });
}

/**
 * Publishes the version before this one again, under a number larger than any
 * used so far: an app never goes back to a smaller one. With no version before
 * it, a 場面 the apps did not ship with is taken down.
 */
export async function rollback(sql: Sql, sceneId: string, upload: (pkg: ScenePackage) => Promise<void>,
): Promise<{ revision: number; restoredFrom: number } | { withdrawn: true }> {
  return await change(sql, async tx => {
    const rows = await tx<{ revision: number; status: string; bundled: boolean }[]>`
      SELECT revision, status, bundled FROM scene_releases WHERE scene_id = ${sceneId} ORDER BY revision DESC`;
    const before = rows.find(row => row.status === "superseded");
    if (!rows.some(row => row.status === "published")) {
      throw new SceneReleaseError("nothing_to_roll_back", `${sceneId}: not published`);
    }
    if (!before && rows.some(row => row.bundled)) {
      throw new SceneReleaseError("nothing_to_roll_back", `${sceneId}: this is the version the apps ship with, there is none before it`);
    }

    let restored: ScenePackage | null = null;
    if (before) {
      const [row] = await tx<{ package: ScenePackage }[]>`
        SELECT package FROM scene_releases WHERE scene_id = ${sceneId} AND revision = ${before.revision}`;
      restored = withRevision(row.package, rows[0].revision + 1);
      await upload(restored);
    }
    // A draft was numbered to follow the version being rolled back.
    await tx`DELETE FROM scene_releases WHERE scene_id = ${sceneId} AND status = 'draft'`;
    await tx`UPDATE scene_releases SET status = 'retired'
      WHERE scene_id = ${sceneId} AND (status = 'published' OR revision = ${before?.revision ?? null})`;
    if (!before || !restored) return { withdrawn: true as const };
    await insertRelease(tx, restored, { status: "published", restoredFrom: before.revision });
    return { revision: restored.scene.revision, restoredFrom: before.revision };
  });
}

/** What an app on this channel lists. Reads no 場面 content, so asking often is cheap. */
export async function catalogFor(sql: Reader, channel: SceneChannel): Promise<SceneCatalog> {
  const statuses = channel === "draft" ? ["published", "draft"] : ["published"];
  const rows = await sql<{ scene_id: string; revision: number; status: string; schema_version: number; destination: string; package_file: string }[]>`
    SELECT DISTINCT ON (scene_id) scene_id, revision, status, schema_version, destination, package_file
    FROM scene_releases WHERE status = ANY(${statuses})
    ORDER BY scene_id, (status = 'draft') DESC`;
  const scenes = rows.map((row): CatalogScene => ({
    id: row.scene_id, revision: row.revision, schemaVersion: row.schema_version,
    destination: row.destination, package: row.package_file,
    ...(row.status === "draft" ? { draft: true as const } : {}),
  }));

  const [index] = await sql<{ groups: SceneGroup[] }[]>`SELECT groups FROM scene_index WHERE channel = ${channel}`;
  const here = new Set(scenes.map(scene => scene.id));
  const groups = (index?.groups ?? []).map(group => ({ ...group, scenes: group.scenes.filter(id => here.has(id)) }));
  // A draft can come from a branch whose index the last push replaced; it must still be there to look at.
  const listed = new Set(groups.flatMap(group => group.scenes));
  if (channel === "draft") groups.at(-1)?.scenes.push(...scenes.filter(scene => scene.draft && !listed.has(scene.id)).map(scene => scene.id));
  return { groups: groups.filter(group => group.scenes.length), scenes };
}

/** Pictures the apps were built with, name → file. */
export async function bundledImages(sql: Reader): Promise<Map<string, string>> {
  const rows = await sql<{ name: string; file: string }[]>`
    SELECT DISTINCT media ->> 'name' AS name, media ->> 'file' AS file
    FROM scene_releases, jsonb_array_elements(package -> 'media') AS media
    WHERE bundled AND media ->> 'file' NOT LIKE '%.mp3'`;
  return new Map(rows.map(row => [row.name, row.file]));
}

export async function releaseRows(sql: Reader): Promise<{ sceneId: string; revision: number; status: string; code: string }[]> {
  const rows = await sql<{ scene_id: string; revision: number; status: string; package_file: string }[]>`
    SELECT scene_id, revision, status, package_file FROM scene_releases ORDER BY scene_id, revision`;
  return rows.map(row => ({ sceneId: row.scene_id, revision: row.revision, status: row.status, code: shortCode(row.package_file) }));
}
