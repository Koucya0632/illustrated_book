// Which 場面 a walk plays: the version the app has when the server still has it,
// else the one published now. Reads lib/scenes's releases; a 場面 nobody has
// released yet comes from the copy in ./content.

import type postgres from "postgres";
import type { RawScene } from "../scenes/package";
import { remember } from "../scenes/remember";
import { sceneById, walkSceneOf, type WalkScene } from "./content";

export interface SceneSource {
  /** What is published now; null when the 場面 was taken down or never existed. */
  current(id: string): Promise<WalkScene | null>;
  /**
   * That revision; when it was published again under a new number, that one;
   * when it was rolled back as bad or is not known here, `current`.
   */
  at(id: string, revision: number | null): Promise<WalkScene | null>;
}

interface Versions {
  published: number | null;
  last: number;
  playable: Set<number>;
  /** Revision → the one that holds its content since a rollback. */
  restoredAs: Map<number, number>;
}

/** The revision to play for an app that has `wanted`. A restored number is always larger, so this ends. */
function playableFor(wanted: number | null, versions: Versions): number | null {
  for (let next = wanted ?? undefined; next !== undefined; next = versions.restoredAs.get(next)) {
    if (versions.playable.has(next)) return next;
  }
  return versions.published;
}

/** How long a process goes on with the versions it last read. */
const REMEMBER_MS = 60_000;

export function createSceneSource(sql: postgres.Sql, options: { now?: () => number } = {}): SceneSource {
  // What a released revision holds never changes, so one read lasts as long as the process.
  const bodies = new Map<string, Promise<WalkScene | null>>();

  const versions = remember(async () => {
    const rows = await sql<{ scene_id: string; revision: number; status: string; restored_from: number | null }[]>`
      SELECT scene_id, revision, status, restored_from FROM scene_releases WHERE status <> 'draft'`;
    const scenes = new Map<string, Versions>();
    for (const row of rows) {
      const scene = scenes.get(row.scene_id)
        ?? { published: null, last: 0, playable: new Set<number>(), restoredAs: new Map<number, number>() };
      scenes.set(row.scene_id, scene);
      if (row.status === "published") scene.published = row.revision;
      if (row.status !== "retired") scene.playable.add(row.revision);
      if (row.restored_from !== null) scene.restoredAs.set(row.restored_from, row.revision);
      scene.last = Math.max(scene.last, row.revision);
    }
    return scenes;
  }, REMEMBER_MS, options.now);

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
    let scene = (await versions()).get(id);
    // The app learnt of this one from a catalogue newer than what is remembered here.
    if (revision !== null && revision > (scene?.last ?? 0)) scene = (await versions(0)).get(id);
    if (!scene) return sceneById(id);
    const playing = scene.published === null ? null : playableFor(revision, scene);
    return playing === null ? null : await body(id, playing);
  }

  return { at, current: id => at(id, null) };
}
