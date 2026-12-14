import { isJapanTravelRelease, japanMediaRetentionRelease, type JapanTravelRelease } from "../catalogue/japan-releases";
import { parsePublicObjectUrl } from "./public-objects";

export const CHUBU01_DEPENDENCIES = "travel-chubu-01-dependencies";
export type JapanMediaRelease = JapanTravelRelease | typeof CHUBU01_DEPENDENCIES;

export function japanReleaseMediaDirectory(release: JapanMediaRelease) {
  const retentionRelease = release === CHUBU01_DEPENDENCIES ? release : japanMediaRetentionRelease(release);
  return `japan/${retentionRelease}/`;
}

export function japanReleaseForMediaPath(key: string) {
  const [namespace, release] = key.split("/");
  return namespace === "japan" && (release === CHUBU01_DEPENDENCIES || isJapanTravelRelease(release)) ? release : null;
}

export function japanReleaseForImageUrl(url: unknown) {
  try {
    const object = parsePublicObjectUrl(url);
    return object?.bucket === "word-images" ? japanReleaseForMediaPath(object.path) : null;
  } catch (error) {
    if (error instanceof URIError) return null;
    throw error;
  }
}

export function japanReleaseMediaPath(
  release: JapanMediaRelease,
  kind: "word" | "category" | "headword" | "example",
  owner: string,
  hash: string,
) {
  const validOwner = kind === "example" ? owner === "{exampleId}" || /^[1-9][0-9]*$/.test(owner)
    : /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(owner);
  if (!validOwner || !/^[a-f0-9]{64}$/.test(hash)) throw new Error("invalid Japan release media identity");
  const prefix = japanReleaseMediaDirectory(release);
  if (kind === "word") return `${prefix}${owner}/${hash}.webp`;
  if (kind === "category") return `${prefix}categories/${owner}/${hash}.webp`;
  return `${prefix}${kind === "headword" ? "headwords" : "examples"}/${owner}/ja-JP/${hash}.mp3`;
}
