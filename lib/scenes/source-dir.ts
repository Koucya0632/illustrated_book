// Reads 場面 out of a tuji-ios checkout, where they are written, and refuses
// what the apps could not show. `scenes` is the folder 場面 are changed in;
// `Tuji/Resources/Scenes` is the frozen copy the apps ship with.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import type { LocalizedText } from "../scene-walk/content";
import { contentFile, mediaNamesOf, type Backdrop, type RawScene, type SceneMediaFile, type ScenePackage } from "./package";
import type { SceneGroup } from "./releases";
import { checkWordReveal } from "./word-reveal-guard";

export type SceneDir = "scenes" | "Tuji/Resources/Scenes";

const NAME = /^[\w-][\w.-]*$/;
const PICTURE_TYPES = ["jpg", "png"];

const readJson = <T>(path: string) => JSON.parse(readFileSync(path, "utf8")) as T;

export function readGroups(iosRepo: string, dir: SceneDir): SceneGroup[] {
  const { groups } = readJson<{ groups: SceneGroup[] }>(join(iosRepo, dir, "index.json"));
  return groups.map(({ id, title, scenes }) => ({ id, title, scenes }));
}

/** tuji-ios's own checks, run on its `scenes` folder. Throws with what they printed. */
export function checkSources(iosRepo: string): void {
  for (const [script, ...args] of [
    ["validate-scenes.mjs", "--dir", "scenes"],
    ["check-word-ids.mjs", "--scenes", "scenes"],
    // A line changed without its clip would be read out the old way.
    ["generate-scene-audio.mjs", "--check", "--scenes", "scenes"],
  ]) {
    const result = spawnSync(process.execPath, [join("scripts/scenes", script), ...args], { cwd: iosRepo, encoding: "utf8" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${script}:\n${result.stderr || result.stdout}`);
  }
}

/** Asset name → file, for every picture in the asset catalogue, whatever folder it is in. */
function assetPictures(iosRepo: string): Map<string, string> {
  const found = new Map<string, string>();
  const root = join(iosRepo, "Tuji/Assets.xcassets");
  if (!existsSync(root)) return found;
  for (const entry of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    const match = /(?:^|\/)([^/]+)\.imageset\/[^/]+\.(jpg|png)$/.exec(entry);
    if (match) found.set(match[1], join(root, entry));
  }
  return found;
}

const isFraction = (value: unknown) => typeof value === "number" && value >= 0 && value <= 1;
const isPoint = (value: unknown) => Array.isArray(value) && value.length === 2 && value.every(isFraction);

function isBackdrop(value: unknown): value is Backdrop {
  const b = value as Backdrop | undefined;
  return !!b && isPoint(b.focus) && Array.isArray(b.spots) && b.spots.every(isPoint) && isFraction(b.propWidth)
    && (b.cardSpot === undefined || isPoint(b.cardSpot)) && (b.counterEdge === undefined || isFraction(b.counterEdge));
}

function isLabel(value: unknown): value is LocalizedText {
  const text = value as LocalizedText | undefined;
  return !!text && [text["zh-Hant"], text["zh-Hans"], text.en].every(words => typeof words === "string" && words.trim() !== "");
}

/**
 * One 場面 with the bytes of every file it names. `bundledImages` is the
 * pictures the apps were built with, name → file: the apps already know where
 * things are in those, and never download them again. null when reading the
 * bundled 場面 themselves.
 */
export async function readScene(iosRepo: string, dir: SceneDir, id: string,
  bundledImages: Map<string, string> | null): Promise<{ pkg: ScenePackage; files: Map<string, Buffer> }> {
  if (!NAME.test(id)) throw new Error(`${id}: not a scene id`);
  const root = join(iosRepo, dir);
  const scene = readJson<RawScene>(join(root, `${id}.json`));
  if (scene.id !== id) throw new Error(`${id}.json: its id is ${scene.id}`);
  checkWordReveal(scene);

  const names = mediaNamesOf(scene);
  const files = new Map<string, Buffer>();
  const media: SceneMediaFile[] = [];
  const add = (name: string, path: string, ext: string): SceneMediaFile => {
    const bytes = readFileSync(path);
    const entry: SceneMediaFile = { name, file: contentFile(bytes, ext), bytes: bytes.length };
    files.set(entry.file, bytes);
    media.push(entry);
    return entry;
  };

  for (const name of names.audio) {
    const path = join(root, "audio", name);
    if (!NAME.test(name) || !name.endsWith(".mp3") || !existsSync(path)) throw new Error(`${id}: no clip ${name}`);
    add(name, path, "mp3");
  }

  const assets = assetPictures(iosRepo);
  const notesPath = join(root, "images/index.json");
  const notes = existsSync(notesPath) ? readJson<Record<string, { backdrop?: unknown; label?: unknown; source?: unknown }>>(notesPath) : {};
  const backgrounds = new Set(Object.values(scene.stage?.steps ?? {}).map(step => step.background));
  const props = new Set(Object.values(scene.stage?.steps ?? {}).flatMap(step => [
    ...(step.props ?? []), ...(step.replies ?? []).flatMap(reply => reply.show ?? []),
  ]));
  for (const name of names.images) {
    if (!NAME.test(name)) throw new Error(`${id}: not a picture name: ${name}`);
    const path = PICTURE_TYPES.map(ext => join(root, "images", `${name}.${ext}`)).find(existsSync) ?? assets.get(name);
    if (!path) throw new Error(`${id}: no picture ${name}`);
    const entry = add(name, path, path.endsWith(".png") ? "png" : "jpg");
    if (!bundledImages) continue;

    const known = bundledImages.get(name);
    if (known === entry.file) continue;
    if (known) throw new Error(`${id}: 圖片 ${name} 換了內容，App 會繼續用內建的那一張，請換檔名`);

    const note = notes[name];
    const image = await sharp(files.get(entry.file)!).metadata();
    const format = path.endsWith(".png") ? "png" : "jpeg";
    if (image.format !== format || !image.width || !image.height) throw new Error(`${id}: ${name} image format does not match its extension`);
    if (backgrounds.has(name)) {
      if (!isBackdrop(note?.backdrop)) throw new Error(`${id}: ${name} needs a backdrop in images/index.json, every position from 0 to 1`);
      const { width, height } = image;
      if (Math.abs((width * 3) / (height * 2) - 1) > 0.01) throw new Error(`${id}: ${name} is ${width}×${height}; a background is 2:3`);
      entry.backdrop = note.backdrop;
    }
    if (props.has(name)) {
      if (!isLabel(note?.label)) throw new Error(`${id}: ${name} needs a label in images/index.json, in zh-Hant, zh-Hans and en`);
      entry.label = note.label;
    }
    // Where it came from and on what terms: a photo bought, found or taken. The apps never read it.
    if (typeof note?.source !== "string" || note.source.trim() === "") {
      throw new Error(`${id}: ${name} needs a source in images/index.json: where the picture is from, and that it may be used`);
    }
  }
  return { pkg: { packageVersion: 1, scene, media }, files };
}
