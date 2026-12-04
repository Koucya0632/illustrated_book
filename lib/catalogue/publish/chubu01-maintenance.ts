import { japanReleaseForMediaPath } from "../../storage/japan-release-media";
import { isChubu01MediaPath } from "../../storage/chubu01-media";
import { WORD_IMAGE_CONTENT_TYPE } from "../../word-image-encode";
import { publicObjectUrl } from "../../storage/public-objects";
import { sha256 } from "./plan";
import {
  isStorageCreateConflict,
  liveStoragePort,
  verifyRemoteObject,
  type ReleaseBucket,
  type StorageObjectPlan,
  type StoragePort,
} from "./storage";

/** Write an immutable version before the caller switches the database reference. */
export async function writeProtectedJapanMediaVersion(
  bucket: ReleaseBucket,
  storagePath: string,
  bytes: Buffer,
  mimeType: typeof WORD_IMAGE_CONTENT_TYPE | "audio/mpeg",
  storage: StoragePort = liveStoragePort(),
): Promise<string> {
  const hash = sha256(bytes);
  const extension = bucket === "word-images" ? "webp" : "mp3";
  const expectedMime = bucket === "word-images" ? WORD_IMAGE_CONTENT_TYPE : "audio/mpeg";
  if ((!isChubu01MediaPath(storagePath) && !japanReleaseForMediaPath(storagePath)) || !storagePath.endsWith(`/${hash}.${extension}`) ||
      mimeType !== expectedMime || bytes.length === 0) {
    throw new Error("Japan travel media version does not match its protected path");
  }
  if (!storage.assertRetention) throw new Error("Japan travel media requires verified R2 retention");
  const url = publicObjectUrl(bucket, storagePath);
  const object: StorageObjectPlan = {
    key: `${bucket}|${storagePath}`, bucket, storagePath, url, localFile: "",
    bytes: bytes.length, contentSha256: hash, mimeType,
    existedBefore: false, uploadedByRun: false, uploadIntent: false, verified: false,
  };
  await storage.assertRetention([object]);
  try {
    const actualUrl = await storage.put(bucket, storagePath, bytes, mimeType);
    if (actualUrl !== url) throw new Error("Japan travel storage returned an unexpected URL");
  } catch (error) {
    if (!isStorageCreateConflict(error)) throw error;
  }
  await verifyRemoteObject(storage, object);
  await storage.assertRetention([object]);
  return url;
}

export const writeChubu01MediaVersion = writeProtectedJapanMediaVersion;
