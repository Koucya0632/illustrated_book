// Which 場面 a walk plays: exactly the version the phone has, rolled back or not
// (docs/adr/0006 in the parent repo), so the 問句 on both sides are the same.
// Reads lib/scenes's releases; a 場面 nobody has released yet comes from the
// copy in ./content.

import type postgres from "postgres";
import type { RawScene } from "../scenes/package";
import { remember } from "../scenes/remember";
import { sceneById, walkSceneOf, type WalkScene } from "./content";

export interface SceneSource {
  /** What is published now; null when the 場面 was taken down or never existed. */
  current(id: string): Promise<WalkScene | null>;
  /**
   * That revision, whatever became of it since; with no revision, `current`.
   * Null when this server never had it: a walk is never swapped to another.
   */
  at(id: string, revision: number | null): Promise<WalkScene | null>;
}

interface Versions {
  published: number | null;
  last: number;
  /** Every revision ever published, retired ones too. */
  known: Set<number>;
}

/** How long a process goes on with the versions it last read. */
const REMEMBER_MS = 60_000;

export function createSceneSource(sql: postgres.Sql, options: { now?: () => number } = {}): SceneSource {
  // What a released revision holds never changes, so one read lasts as long as the process.
  const bodies = new Map<string, Promise<WalkScene | null>>();

  const versions = remember(async () => {
    const rows = await sql<{ scene_id: string; revision: number; status: string }[]>`
      SELECT scene_id, revision, status FROM scene_releases WHERE status <> 'draft'`;
    const scenes = new Map<string, Versions>();
    for (const row of rows) {
      const scene = scenes.get(row.scene_id) ?? { published: null, last: 0, known: new Set<number>() };
      scenes.set(row.scene_id, scene);
      if (row.status === "published") scene.published = row.revision;
      scene.known.add(row.revision);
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
    if (!scene) {
      const copy = sceneById(id);
      return copy && (revision === null || revision === copy.revision) ? copy : null;
    }
    const playing = revision ?? scene.published;
    return playing !== null && scene.known.has(playing) ? await body(id, playing) : null;
  }

  return { at, current: id => at(id, null) };
}
