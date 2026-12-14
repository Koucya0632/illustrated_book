// Which 場面 a walk plays: the version the app has when the server still has it,
// else the one published now. Reads lib/scenes's releases; a 場面 nobody has
// released yet comes from the copy in ./content.

import type postgres from "postgres";
import type { RawScene } from "../scenes/package";
import { sceneById, walkSceneOf, type WalkScene } from "./content";

export interface SceneSource {
  /** What is published now; null when the 場面 was taken down or never existed. */
  current(id: string): Promise<WalkScene | null>;
  /** That revision, unless it was rolled back or is not known here; then `current`. */
  at(id: string, revision: number | null): Promise<WalkScene | null>;
}

interface Versions {
  published: number | null;
  playable: Set<number>;
}

/** How long a process goes on with the versions it last read. */
const REMEMBER_MS = 60_000;

export function createSceneSource(sql: postgres.Sql, options: { now?: () => number } = {}): SceneSource {
  const now = options.now ?? Date.now;
  let latest: { at: number; versions: Promise<Map<string, Versions>> } | null = null;
  // What a released revision holds never changes, so one read lasts as long as the process.
  const bodies = new Map<string, Promise<WalkScene | null>>();

  async function readVersions(): Promise<Map<string, Versions>> {
    const rows = await sql<{ scene_id: string; revision: number; status: string }[]>`
      SELECT scene_id, revision, status FROM scene_releases WHERE status <> 'draft'`;
    const scenes = new Map<string, Versions>();
    for (const row of rows) {
      const scene = scenes.get(row.scene_id) ?? { published: null, playable: new Set<number>() };
      scenes.set(row.scene_id, scene);
      if (row.status === "published") scene.published = row.revision;
      if (row.status !== "retired") scene.playable.add(row.revision);
    }
    return scenes;
  }

  async function versionsOf(id: string): Promise<Versions | null> {
    const asked = now();
    if (!latest || asked - latest.at >= REMEMBER_MS) {
      const read = { at: asked, versions: readVersions() };
      latest = read;
      read.versions.catch(() => { if (latest === read) latest = null; });
    }
    return (await latest.versions).get(id) ?? null;
  }

  async function body(id: string, revision: number): Promise<WalkScene | null> {
    const key = `${id}@${revision}`;
    let scene = bodies.get(key);
    if (!scene) {
      scene = (async () => {
        const [row] = await sql<{ scene: RawScene }[]>`
          SELECT package -> 'scene' AS scene FROM scene_releases WHERE scene_id = ${id} AND revision = ${revision}`;
        return row ? walkSceneOf(row.scene) : null;
      })();
      bodies.set(key, scene);
      scene.catch(() => bodies.delete(key));
    }
    return await scene;
  }

  async function at(id: string, revision: number | null): Promise<WalkScene | null> {
    const versions = await versionsOf(id);
    if (!versions) return sceneById(id);
    if (versions.published === null) return null;
    return await body(id, revision !== null && versions.playable.has(revision) ? revision : versions.published);
  }

  return { at, current: id => at(id, null) };
}
