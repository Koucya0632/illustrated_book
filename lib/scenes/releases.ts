// What state each 場面版本 is in, and the moves between them: draft, publish,
// roll back, discard. Only the database is touched here, and storage through
// the callbacks: files are in storage before any row names them.

import { createHash } from "node:crypto";
import type postgres from "postgres";
import type { LocalizedText } from "../scene-walk/content";
import { encodePackage, mediaNamesOf, shortCode, withRevision, type ScenePackage } from "./package";
import { checkWordReveal } from "./word-reveal-guard";
import { checkMobileContract } from "./mobile-contract";

/** Formats some released app can play. A new 題型 is added here when its app version is out. */
export const PUBLISHABLE_SCHEMAS = [3];
// English-learning scenes are still a handoff; neither client has shipped them.
export const PUBLISHABLE_DESTINATIONS: readonly string[] = ["japan"];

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

export type SceneChannel = "published" | "draft";

export interface SceneCatalog {
  channel: SceneChannel;
  /** One up with every change to this channel. An app takes only a larger one. */
  catalogRevision: number;
  /** Only the draft one: what the Debug app shows, and what publishing asks for. */
  code?: string;
  groups: SceneGroup[];
  scenes: CatalogScene[];
}

export class SceneReleaseError extends Error {
  constructor(
    readonly code: "wrong_revision" | "wrong_code" | "no_draft" | "unpublishable_schema" | "unpublishable_destination" | "unlisted" | "nothing_to_roll_back"
      | "already_imported" | "nothing_to_publish",
    message: string,
  ) {
    super(message);
    this.name = "SceneReleaseError";
  }
}

function checkPublishableDestination(id: string, destination: string): void {
  if (!PUBLISHABLE_DESTINATIONS.includes(destination)) {
    throw new SceneReleaseError("unpublishable_destination", `${id}: destination ${destination} cannot be published`);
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

/** Once per change, for each channel whose catalogue it changes. */
async function bump(tx: postgres.TransactionSql, ...channels: SceneChannel[]) {
  for (const channel of channels) {
    await tx`INSERT INTO scene_index (channel, groups, revision) VALUES (${channel}, '[]'::jsonb, 1)
      ON CONFLICT (channel) DO UPDATE SET revision = scene_index.revision + 1, updated_at = now()`;
  }
}

/** JSON with every object's keys in order, so the same catalogue always reads the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Every version, group and order in a catalogue, in 8 characters. The number is not in it. */
export function catalogCode(catalog: Pick<SceneCatalog, "groups" | "scenes">): string {
  const scenes = [...catalog.scenes].sort((a, b) => (a.id < b.id ? -1 : 1)).map(scene => [scene.id, scene.revision, scene.package]);
  return createHash("sha256").update(canonical({ groups: catalog.groups, scenes })).digest("hex").slice(0, 8);
}

async function insertRelease(tx: postgres.TransactionSql, pkg: ScenePackage,
  row: { status: "draft" | "published"; bundled?: boolean; restoredFrom?: number }): Promise<string> {
  const { scene } = pkg;
  checkWordReveal(scene);
  if (row.status === "published" && !PUBLISHABLE_SCHEMAS.includes(scene.schemaVersion)) {
    throw new SceneReleaseError("unpublishable_schema", `${scene.id}: schema cannot be published`);
  }
  if (row.status === "published") checkPublishableDestination(scene.id, scene.destination);
  if (row.status === "published") checkMobileContract(scene);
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
  checkWordReveal(pkg.scene);
  const { id, revision } = pkg.scene;
  return await change(sql, async tx => {
    const next = await nextRevision(tx, id);
    if (revision !== next) {
      throw new SceneReleaseError("wrong_revision", `${id}: revision is ${revision}, the next one is ${next}`);
    }
    await tx`DELETE FROM scene_releases WHERE scene_id = ${id} AND status = 'draft'`;
    const file = await insertRelease(tx, pkg, { status: "draft" });
    if (groups) await writeGroups(tx, "draft", groups);
    await bump(tx, "draft");
    return { code: shortCode(file) };
  });
}

/** The 場面 the apps were built with, as revision 1. Once only. */
export async function importBundled(sql: Sql, pkgs: ScenePackage[], groups: SceneGroup[]): Promise<void> {
  for (const pkg of pkgs) {
    checkWordReveal(pkg.scene);
    if (!PUBLISHABLE_SCHEMAS.includes(pkg.scene.schemaVersion)) throw new SceneReleaseError("unpublishable_schema", `${pkg.scene.id}: schema cannot be published`);
    checkPublishableDestination(pkg.scene.id, pkg.scene.destination);
    checkMobileContract(pkg.scene);
  }
  await change(sql, async tx => {
    const known = await tx<{ scene_id: string }[]>`
      SELECT DISTINCT scene_id FROM scene_releases WHERE scene_id = ANY(${pkgs.map(pkg => pkg.scene.id)})`;
    if (known.length) {
      throw new SceneReleaseError("already_imported", `already in the database: ${known.map(row => row.scene_id).join(", ")}`);
    }
    for (const pkg of pkgs) await insertRelease(tx, pkg, { status: "published", bundled: true });
    await writeGroups(tx, "draft", groups);
    await writeGroups(tx, "published", groups);
    await bump(tx, "published", "draft");
  });
}

/** What publishing is about to do to what the apps list. */
export interface PublishChange {
  scenes: { id: string; from: number | null; to: number }[];
  groups: { from: SceneGroup[]; to: SceneGroup[] };
}

/** Verify public bytes before publishing or restoring a package. */
async function verifyPublicPackage(pkg: ScenePackage, packageFile: string, sceneId: string,
  readObject: ((file: string) => Promise<Buffer>) | undefined, verifiedMedia = new Map<string, Promise<number>>()): Promise<void> {
  // This checks the public object observed now. Storage is mutable and is not
  // locked by this DB transaction: later replacement or stale CDN bytes remain
  // unprotected until storage immutability or verified delivery is enforced.
  if (!readObject) throw new Error("cannot publish without reading the stored package");
  if (!/^[0-9a-f]{64}\.json$/.test(packageFile)) throw new Error(`${sceneId}: invalid stored object name`);
  const bytes = await readObject(packageFile);
  if (createHash("sha256").update(bytes).digest("hex") + ".json" !== packageFile) {
    throw new Error(`${sceneId}: stored object hash differs from its name`);
  }
  let object: ScenePackage;
  try { object = JSON.parse(bytes.toString("utf8")) as ScenePackage; } catch { throw new Error(`${sceneId}: invalid stored package JSON`); }
  if (canonical(object) !== canonical(pkg)) throw new Error(`${sceneId}: stored object differs from database package`);
  checkWordReveal(object.scene);
  if (!Array.isArray(object.media)) throw new Error(`${sceneId}: invalid media list`);
  const byName = new Map<string, string>();
  for (const media of object.media) {
    if (!media || typeof media.name !== "string" || !media.name || byName.has(media.name) ||
        typeof media.file !== "string" || !/^[0-9a-f]{64}\.(mp3|png|jpg)$/.test(media.file) ||
        !Number.isSafeInteger(media.bytes) || media.bytes <= 0 || media.bytes > 5_000_000) {
      throw new Error(`${sceneId}: invalid media metadata`);
    }
    byName.set(media.name, media.file);
  }
  const required = mediaNamesOf(object.scene);
  for (const name of required.audio) {
    if (!byName.get(name)?.endsWith(".mp3")) throw new Error(`${sceneId}: missing audio ${name} in media list`);
  }
  for (const name of required.images) {
    if (!/\.(jpg|png)$/.test(byName.get(name) ?? "")) throw new Error(`${sceneId}: missing image ${name} in media list`);
  }
  // Bound both concurrent buffers and the time spent holding the catalogue lock.
  // Wait for every read in a failed batch to settle before the transaction exits.
  for (let offset = 0; offset < object.media.length; offset += 8) {
    const batch = object.media.slice(offset, offset + 8);
    const results = await Promise.allSettled(batch.map(async media => {
      let task = verifiedMedia.get(media.file);
      if (!task) {
        task = (async () => {
          const content = await readObject(media.file);
          if (createHash("sha256").update(content).digest("hex") !== media.file.slice(0, 64)) {
            throw new Error(`${sceneId}: media ${media.file} hash differs from its name`);
          }
          return content.length;
        })();
        verifiedMedia.set(media.file, task);
      }
      if (await task !== media.bytes) throw new Error(`${sceneId}: media ${media.file} size differs from the package`);
    }));
    const failure = results.find(result => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }
}

/**
 * Makes the published catalogue the draft one, whole: every draft, the groups
 * and their order. `code` is what the person saw above the list in the Debug
 * app, so a draft catalogue changed since then is refused. `announce` hears
 * what will change once nothing can refuse it.
 */
export async function publishCatalog(sql: Sql, code: string, announce: (change: PublishChange) => void = () => {},
  readObject?: (file: string) => Promise<Buffer>): Promise<void> {
  await change(sql, async tx => {
    const seen = await catalogFor(tx, "draft");
    if (seen.code !== code) throw new SceneReleaseError("wrong_code", `the draft catalogue is now ${seen.code}, not ${code}`);
    const before = await catalogFor(tx, "published");
    const drafts = seen.scenes.filter(scene => scene.draft);
    if (!drafts.length && canonical(before.groups) === canonical(seen.groups)) {
      throw new SceneReleaseError("nothing_to_publish", "the draft catalogue is the published one");
    }
    for (const draft of drafts) {
      if (!PUBLISHABLE_SCHEMAS.includes(draft.schemaVersion)) {
        throw new SceneReleaseError("unpublishable_schema", `${draft.id}: no released app plays schema ${draft.schemaVersion}`);
      }
      checkPublishableDestination(draft.id, draft.destination);
    }
    // Recheck persisted packages while holding the same transaction lock as publication.
    const stored = await tx<{ scene_id: string; revision: number; schema_version: number; destination: string; package_file: string; package: ScenePackage }[]>`
      SELECT scene_id, revision, schema_version, destination, package_file, package
      FROM scene_releases WHERE status = 'draft' FOR UPDATE`;
    if (stored.length !== drafts.length) throw new Error("draft catalogue does not match stored packages");
    // Only retain lengths, not the media themselves: large catalogues share clips and photos.
    const verifiedMedia = new Map<string, Promise<number>>();
    for (const row of stored) {
      const entry = drafts.find(draft => draft.id === row.scene_id);
      const scene = row.package?.scene;
      if (!entry || !scene || row.package.packageVersion !== 1 || scene.id !== row.scene_id || scene.revision !== row.revision ||
          scene.schemaVersion !== row.schema_version || scene.destination !== row.destination || entry.package !== row.package_file ||
          entry.revision !== row.revision || entry.schemaVersion !== row.schema_version || entry.destination !== row.destination) {
        throw new Error(`${row.scene_id}: stored package metadata differs from draft catalogue`);
      }
      checkWordReveal(scene);
      checkMobileContract(scene);
      await verifyPublicPackage(row.package, row.package_file, row.scene_id, readObject, verifiedMedia);
    }
    // The last push may have come from a branch that does not have every scene.
    const listed = new Set(seen.groups.flatMap(group => group.scenes));
    const unlisted = seen.scenes.filter(scene => !listed.has(scene.id)).map(scene => scene.id);
    if (unlisted.length) {
      throw new SceneReleaseError("unlisted",
        `the groups of the last push do not list ${unlisted.join(", ")}; push again from a checkout whose index.json lists every published scene`);
    }

    for (const { id } of drafts) {
      await tx`UPDATE scene_releases SET status = 'superseded' WHERE scene_id = ${id} AND status = 'published'`;
      await tx`UPDATE scene_releases SET status = 'published', published_at = now() WHERE scene_id = ${id} AND status = 'draft'`;
    }
    // Both: the Debug app keeps showing a published scene where it went out.
    await writeGroups(tx, "published", seen.groups);
    await writeGroups(tx, "draft", seen.groups);
    await bump(tx, "published", "draft");
    announce({
      scenes: drafts.map(({ id, revision }) => ({ id, from: before.scenes.find(scene => scene.id === id)?.revision ?? null, to: revision })),
      groups: { from: before.groups, to: seen.groups },
    });
  });
}

/**
 * Drops a draft, and removes from storage the files no other version names.
 * The files go before the row does, inside the change: if they cannot be
 * removed, the draft stays.
 */
export async function discardDraft(sql: Sql, sceneId: string, remove: (files: string[]) => Promise<void>,
): Promise<{ removed: string[] }> {
  return await change(sql, async tx => {
    const [draft] = await tx<{ package: ScenePackage; package_file: string }[]>`
      SELECT package, package_file FROM scene_releases WHERE scene_id = ${sceneId} AND status = 'draft'`;
    if (!draft) throw new SceneReleaseError("no_draft", `${sceneId}: no draft`);
    const own = new Set([draft.package_file, ...draft.package.media.map(media => media.file)]);
    const used = await tx<{ file: string }[]>`
      SELECT package_file AS file FROM scene_releases WHERE NOT (scene_id = ${sceneId} AND status = 'draft')
      UNION
      SELECT media ->> 'file' FROM scene_releases, jsonb_array_elements(package -> 'media') AS media
      WHERE NOT (scene_id = ${sceneId} AND status = 'draft')`;
    for (const { file } of used) own.delete(file);
    const removed = [...own].sort();
    await tx`DELETE FROM scene_releases WHERE scene_id = ${sceneId} AND status = 'draft'`;
    await bump(tx, "draft");
    if (removed.length) await remove(removed);
    return { removed };
  });
}

/**
 * Publishes the version before this one again, under a number larger than any
 * used so far: an app never goes back to a smaller one. With no version before
 * it, a 場面 the apps did not ship with is taken down.
 */
export async function rollback(sql: Sql, sceneId: string, upload: (pkg: ScenePackage) => Promise<void>,
  readObject?: (file: string) => Promise<Buffer>,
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
      const [row] = await tx<{ package: ScenePackage; schema_version: number; destination: string }[]>`
        SELECT package, schema_version, destination FROM scene_releases WHERE scene_id = ${sceneId} AND revision = ${before.revision}`;
      if (!row?.package?.scene || row.package.packageVersion !== 1 || row.package.scene.id !== sceneId ||
          row.package.scene.revision !== before.revision || row.package.scene.schemaVersion !== row.schema_version ||
          row.package.scene.destination !== row.destination) throw new Error(`${sceneId}: stored rollback package metadata differs`);
      restored = withRevision(row.package, rows[0].revision + 1);
      checkWordReveal(restored.scene);
      if (!PUBLISHABLE_SCHEMAS.includes(restored.scene.schemaVersion)) throw new SceneReleaseError("unpublishable_schema", `${sceneId}: schema cannot be published`);
      checkPublishableDestination(sceneId, restored.scene.destination);
      checkMobileContract(restored.scene);
      await upload(restored);
      await verifyPublicPackage(restored, encodePackage(restored).file, sceneId, readObject);
    }
    // A draft was numbered to follow the version being rolled back.
    await tx`DELETE FROM scene_releases WHERE scene_id = ${sceneId} AND status = 'draft'`;
    await tx`UPDATE scene_releases SET status = 'retired'
      WHERE scene_id = ${sceneId} AND (status = 'published' OR revision = ${before?.revision ?? null})`;
    await bump(tx, "published", "draft");
    if (!before || !restored) return { withdrawn: true as const };
    await insertRelease(tx, restored, { status: "published", restoredFrom: before.revision });
    return { revision: restored.scene.revision, restoredFrom: before.revision };
  });
}

/**
 * What an app on this channel lists. Reads no 場面 content, so asking often is
 * cheap. One statement, so the number, the groups and the versions are from
 * the same moment even while a change commits.
 */
export async function catalogFor(sql: Reader, channel: SceneChannel): Promise<SceneCatalog> {
  const statuses = channel === "draft" ? ["published", "draft"] : ["published"];
  type Row = { scene_id: string; revision: number; status: string; schema_version: number; destination: string; package_file: string };
  const [found] = await sql<{ revision: number | null; groups: SceneGroup[] | null; rows: Row[] }[]>`
    SELECT i.revision, i.groups, COALESCE((
      SELECT json_agg(r ORDER BY r.scene_id) FROM (
        SELECT DISTINCT ON (scene_id) scene_id, revision, status, schema_version, destination, package_file
        FROM scene_releases WHERE status = ANY(${statuses})
        ORDER BY scene_id, (status = 'draft') DESC) AS r
    ), '[]'::json) AS rows
    FROM (SELECT 1) AS one LEFT JOIN scene_index AS i ON i.channel = ${channel}`;
  const scenes = found.rows.map((row): CatalogScene => ({
    id: row.scene_id, revision: row.revision, schemaVersion: row.schema_version,
    destination: row.destination, package: row.package_file,
    ...(row.status === "draft" ? { draft: true as const } : {}),
  }));

  const here = new Set(scenes.map(scene => scene.id));
  const groups = (found.groups ?? []).map(group => ({ ...group, scenes: group.scenes.filter(id => here.has(id)) }));
  // A draft can come from a branch whose index the last push replaced; it must still be there to look at.
  const listed = new Set(groups.flatMap(group => group.scenes));
  if (channel === "draft") groups.at(-1)?.scenes.push(...scenes.filter(scene => scene.draft && !listed.has(scene.id)).map(scene => scene.id));
  const catalog = { groups: groups.filter(group => group.scenes.length), scenes };
  return {
    channel, catalogRevision: found.revision ?? 0,
    ...(channel === "draft" ? { code: catalogCode(catalog) } : {}),
    ...catalog,
  };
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
