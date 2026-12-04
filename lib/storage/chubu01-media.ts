import { parsePublicObjectUrl } from "./public-objects";

export const CHUBU01 = "travel-chubu-01";
export const CHUBU01_MEDIA_DIRECTORY = `japan/${CHUBU01}/`;

export function isChubu01MediaPath(path: string): boolean {
  return path.startsWith(CHUBU01_MEDIA_DIRECTORY);
}

export function isChubu01MediaObject(bucket: string, path: string): boolean {
  return (bucket === "word-images" || bucket === "word-audio") && isChubu01MediaPath(path);
}

export function isChubu01ImageUrl(url: unknown): boolean {
  try {
    const object = parsePublicObjectUrl(url);
    return object?.bucket === "word-images" && isChubu01MediaPath(object.path);
  } catch (error) {
    if (error instanceof URIError) return false;
    throw error;
  }
}

export function chubu01ImagePath(kind: "word" | "category", id: string, sha256: string): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error("invalid Chubu 01 image identity");
  }
  return `${CHUBU01_MEDIA_DIRECTORY}${kind === "category" ? "categories/" : ""}${id}/${sha256}.webp`;
}

export function chubu01AudioPath(
  kind: "headword" | "example",
  id: string,
  locale: string,
  sha256: string,
): string {
  const validId = kind === "headword"
    ? /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)
    : id === "{exampleId}" || /^[1-9][0-9]*$/.test(id);
  if (!validId || !/^(ja-JP|en-US|en-GB)$/.test(locale) || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error("invalid Chubu 01 audio identity");
  }
  return `${CHUBU01_MEDIA_DIRECTORY}${kind === "headword" ? "headwords" : "examples"}/${id}/${locale}/${sha256}.mp3`;
}

export function selectCatalogueAudioMaintenance<T extends { wordId: string; locale: string }>(
  jobs: T[],
  protectedWordIds: ReadonlySet<string>,
  targetWordId: string | null,
): T[] {
  // A whole-catalogue rebuild must not regenerate protected media. A
  // targeted Chubu refresh can use the approved Japanese audio lane.
  return jobs.filter(({ wordId, locale }) => !protectedWordIds.has(wordId) ||
    (wordId === targetWordId && locale === "ja-JP"));
}
