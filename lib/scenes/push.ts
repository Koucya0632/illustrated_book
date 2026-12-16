// Puts 場面 on the server: read and check everything, upload the files storage
// does not have, then write the rows. In that order, so a row never names a
// file an app cannot fetch; and once more after the rows, for a file a
// `discard` removed in between because no row named it yet.

import { encodePackage, type ScenePackage } from "./package";
import type { SceneGroup } from "./releases";
import { readGroups, readScene } from "./source-dir";

/** `scene-media/files` in storage. Every file there is named by its sha256. */
export interface SceneStorage {
  stored(): Promise<Set<string>>;
  put(file: string, bytes: Buffer, contentType: string): Promise<void>;
}

export interface PushDependencies {
  check(iosRepo: string): void;
  bundledImages(): Promise<Map<string, string>>;
  nextRevision(sceneId: string): Promise<number>;
  saveDraft(pkg: ScenePackage, groups: SceneGroup[] | null): Promise<{ code: string }>;
  storage: SceneStorage;
}

const CONTENT_TYPES: Record<string, string> = {
  mp3: "audio/mpeg", jpg: "image/jpeg", png: "image/png", json: "application/json",
};
const UPLOADS_AT_ONCE = 8;

async function upload(storage: SceneStorage, files: Map<string, Buffer>): Promise<number> {
  const stored = await storage.stored();
  const waiting = [...files].filter(([file]) => !stored.has(file));
  const count = waiting.length;
  await Promise.all(Array.from({ length: UPLOADS_AT_ONCE }, async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const [file, bytes] = next;
      await storage.put(file, bytes, CONTENT_TYPES[file.split(".")[1]]);
    }
  }));
  return count;
}

/** The media first, then the 場面檔 that names it. */
export async function uploadScenes(storage: SceneStorage, scenes: { pkg: ScenePackage; files: Map<string, Buffer> }[]): Promise<number> {
  const media = await upload(storage, new Map(scenes.flatMap(({ files }) => [...files])));
  const packages = await upload(storage, new Map(scenes.map(({ pkg }) => {
    const { file, body } = encodePackage(pkg);
    return [file, body] as const;
  })));
  return media + packages;
}

export async function pushScenes(deps: PushDependencies, iosRepo: string, ids: string[],
): Promise<{ id: string; revision: number; code: string }[]> {
  deps.check(iosRepo);
  const groups = readGroups(iosRepo, "scenes");
  const listed = new Set(groups.flatMap(group => group.scenes));
  const bundledImages = await deps.bundledImages();
  const scenes: Awaited<ReturnType<typeof readScene>>[] = [];
  for (const id of ids) {
    if (!listed.has(id)) throw new Error(`${id}: in no group of index.json, so no app would list it`);
    const read = await readScene(iosRepo, "scenes", id, bundledImages);
    const next = await deps.nextRevision(id);
    if (read.pkg.scene.revision !== next) throw new Error(`${id}: revision is ${read.pkg.scene.revision}, the next one is ${next}`);
    scenes.push(read);
  }
  await uploadScenes(deps.storage, scenes);
  const drafts: { id: string; revision: number; code: string }[] = [];
  for (const { pkg } of scenes) {
    drafts.push({ id: pkg.scene.id, revision: pkg.scene.revision, ...await deps.saveDraft(pkg, groups) });
  }
  // Named by a row now, so no later discard removes them.
  await uploadScenes(deps.storage, scenes);
  return drafts;
}
