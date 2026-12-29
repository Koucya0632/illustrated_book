import { contentFile, encodePackage, mediaNamesOf, type RawScene, type ScenePackage } from "../../../lib/scenes/package";

/** Synthetic bytes for version tests; they are not playable media. */
export function publishedPackage(scene: RawScene): { candidate: ScenePackage; readObject(file: string): Promise<Buffer> } {
  const objects = new Map<string, Buffer>();
  const names = mediaNamesOf(scene);
  const media = [...names.audio.map(name => ({ name, ext: "mp3" })), ...names.images.map(name => ({ name, ext: "png" }))]
    .map(({ name, ext }) => {
      const bytes = Buffer.from(`fixture:${name}`), file = contentFile(bytes, ext);
      objects.set(file, bytes);
      return { name, file, bytes: bytes.length };
    });
  const candidate: ScenePackage = { packageVersion: 1, scene, media };
  const encoded = encodePackage(candidate);
  objects.set(encoded.file, encoded.body);
  return { candidate, async readObject(file) {
    const bytes = objects.get(file);
    if (!bytes) throw new Error(`missing fixture object ${file}`);
    return bytes;
  } };
}
