// The shared publisher's Storage side. Objects are content-addressed and
// written only when absent; every byte is downloaded and hashed back before
// the database transaction may reference it.

import fs from "node:fs";
import path from "node:path";
import { WORD_IMAGE_CONTENT_TYPE } from "../../word-image-encode";
import { publicObjectUrl } from "../../storage/public-objects";
import {
  listPublicObjects,
  putPublicObject,
} from "../../storage/public-writer";
import { r2PublisherStorage, r2PublisherTarget } from "./r2-storage";
import { sha256, type PublishPlan } from "./plan";

export type ReleaseBucket = "word-images" | "word-audio";

export interface StorageObjectPlan {
  key: string;
  bucket: ReleaseBucket;
  storagePath: string;
  url: string;
  localFile: string;
  bytes: number;
  contentSha256: string;
  mimeType: string;
  existedBefore: boolean;
  uploadedByRun: boolean;
  uploadIntent: boolean;
  verified: boolean;
}

/** What the publisher needs from object storage. */
export type StoragePort = {
  /** Verify provider retention on every planned key before R2 publication. */
  assertRetention?: (objects: readonly StorageObjectPlan[]) => Promise<void>;
  /** Every object path in a bucket. */
  list(bucket: ReleaseBucket): Promise<string[]>;
  /** Create an object that must not exist yet; returns its public URL. */
  put(bucket: ReleaseBucket, storagePath: string, bytes: Buffer, contentType: string): Promise<string>;
  /** Download a public URL, bypassing caches. */
  fetch(url: string): Promise<{ status: number; contentType: string | null; bytes: Buffer }>;
};

/** Production Storage: the configured public writer and the public CDN. */
export function liveStoragePort(env: NodeJS.ProcessEnv = process.env): StoragePort {
  if (env.NEXT_PUBLIC_ASSET_BASE_URL) return r2PublisherStorage(env);
  return {
    list: (bucket) => listPublicObjects(bucket, ""),
    put: (bucket, storagePath, bytes, contentType) =>
      putPublicObject(bucket, storagePath, bytes, { contentType, upsert: false, requireAbsent: true }),
    async fetch(url) {
      const response = await fetch(url, { cache: "no-store", redirect: "error" });
      return {
        status: response.status,
        contentType: response.headers.get("content-type"),
        bytes: Buffer.from(await response.arrayBuffer()),
      };
    },
  };
}

/** Identity of the physical Storage target, without credentials. A plan and
 * an apply manifest record it; a run against another target is refused. */
export function storageTarget(env: NodeJS.ProcessEnv = process.env) {
  const identity = env.NEXT_PUBLIC_ASSET_BASE_URL
    ? r2PublisherTarget(env)
    : { backend: "supabase" as const, supabaseUrl: env.NEXT_PUBLIC_SUPABASE_URL ?? "" };
  return { ...identity, fingerprint: sha256(JSON.stringify(identity)).slice(0, 12) };
}

type PlannedArtifact = Pick<StorageObjectPlan, "bucket" | "storagePath" | "localFile" | "bytes" | "contentSha256" | "mimeType">;

export type PlannedEntryMedia = {
  image: PlannedArtifact;
  headwordAudio: PlannedArtifact[];
  examples: { ownerKey: string; audio: PlannedArtifact[] }[];
};

/** Resolve content-addressed objects after the database has allocated example IDs. */
export function resolveStorageObjects(
  entries: readonly PlannedEntryMedia[],
  categoryImages: readonly PlannedArtifact[],
  exampleIds: Record<string, string>,
  expectedCount: number,
): StorageObjectPlan[] {
  const objects: StorageObjectPlan[] = [];
  const add = (artifact: PlannedArtifact, concretePath: string) => {
    objects.push({
      key: `${artifact.bucket}|${concretePath}`,
      bucket: artifact.bucket,
      storagePath: concretePath,
      url: publicObjectUrl(artifact.bucket, concretePath),
      localFile: artifact.localFile,
      bytes: artifact.bytes,
      contentSha256: artifact.contentSha256,
      mimeType: artifact.mimeType,
      existedBefore: false,
      uploadedByRun: false,
      uploadIntent: false,
      verified: false,
    });
  };
  for (const image of categoryImages) add(image, image.storagePath);
  for (const item of entries) {
    add(item.image, item.image.storagePath);
    for (const audio of item.headwordAudio) add(audio, audio.storagePath);
    for (const example of item.examples) {
      const exampleId = exampleIds[example.ownerKey];
      if (!exampleId) throw new Error(`${example.ownerKey}: unresolved example ID`);
      for (const audio of example.audio) {
        add(audio, audio.storagePath.replace("{exampleId}", exampleId));
      }
    }
  }
  if (objects.length !== expectedCount || new Set(objects.map(({ key }) => key)).size !== expectedCount) {
    throw new Error("resolved Storage object plan is incomplete or duplicated");
  }
  return objects;
}

export function buildStorageObjects(plan: PublishPlan, exampleIds: Record<string, string>): StorageObjectPlan[] {
  return resolveStorageObjects(plan.entries, plan.category ? [plan.category.image] : [],
    exampleIds, plan.summary.storageObjects);
}

export type RemoteObjectEvidence = Pick<StorageObjectPlan, "key" | "url" | "contentSha256" | "mimeType"> &
  {bytes?: number};

export async function verifyRemoteObject(storage: Pick<StoragePort, "fetch">, object: RemoteObjectEvidence) {
  const response = await storage.fetch(object.url);
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`${object.key}: remote HTTP ${response.status}`);
  }
  const contentType = response.contentType?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== object.mimeType) {
    throw new Error(`${object.key}: remote content type ${contentType ?? "missing"} differs from ${object.mimeType}`);
  }
  if ((object.bytes !== undefined && response.bytes.length !== object.bytes) || sha256(response.bytes) !== object.contentSha256) {
    throw new Error(`${object.key}: remote bytes do not match the expected artifact`);
  }
}

export async function verifyAllRemoteObjects(storage: Pick<StoragePort, "fetch">, objects: readonly RemoteObjectEvidence[]) {
  for (let index = 0; index < objects.length; index += 20) {
    await Promise.all(objects.slice(index, index + 20).map((object) => verifyRemoteObject(storage, object)));
  }
}

export function isStorageCreateConflict(error: unknown): boolean {
  const response = error as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  const status = response?.$metadata?.httpStatusCode;
  return status === 412 || (status === 409 && response?.name === "ObjectLockedByBucketPolicy");
}

/** Upload every planned object that is absent, journaling intent before each
 * write and success after it, so an interrupted run resumes exactly. */
export async function stageStorage(
  storage: StoragePort,
  root: string,
  manifest: { status: string; updatedAt: string; storageObjects: StorageObjectPlan[] },
  journal: () => void | Promise<void>,
  log: (line: string) => void,
) {
  const existingByBucket = new Map<ReleaseBucket, Set<string>>([
    ["word-images", new Set(await storage.list("word-images"))],
    ["word-audio", new Set(await storage.list("word-audio"))],
  ]);
  manifest.status = "uploading";
  manifest.updatedAt = new Date().toISOString();
  await journal();
  for (const [index, object] of manifest.storageObjects.entries()) {
    if (object.verified) {
      await verifyRemoteObject(storage, object);
      continue;
    }
    const existing = existingByBucket.get(object.bucket)!.has(object.storagePath);
    if (existing) {
      await verifyRemoteObject(storage, object);
      // Intent alone cannot prove whether this run or a competing writer
      // created the object. Keep an unknown owner conservatively as existing.
      if (!object.uploadedByRun) object.existedBefore = true;
    } else {
      const localBytes = fs.readFileSync(path.resolve(root, object.localFile));
      if (localBytes.length !== object.bytes || sha256(localBytes) !== object.contentSha256) {
        throw new Error(`${object.key}: local artifact changed before upload`);
      }
      object.existedBefore = false;
      object.uploadIntent = true;
      manifest.updatedAt = new Date().toISOString();
      await journal();
      try {
        const url = await storage.put(
          object.bucket,
          object.storagePath,
          localBytes,
          object.bucket === "word-images" ? WORD_IMAGE_CONTENT_TYPE : object.mimeType,
        );
        if (url !== object.url) throw new Error(`${object.key}: writer returned an unexpected URL`);
        object.uploadedByRun = true;
        await verifyRemoteObject(storage, object);
      } catch (error) {
        // A concurrent or earlier interrupted create can win after listing.
        // R2 evaluates bucket retention before the create-only precondition.
        // Reconcile only these specific responses by reading the complete object.
        if (!isStorageCreateConflict(error)) throw error;
        await verifyRemoteObject(storage, object);
        object.existedBefore = true;
        object.uploadedByRun = false;
      }
    }
    object.verified = true;
    manifest.updatedAt = new Date().toISOString();
    await journal();
    if ((index + 1) % 25 === 0 || index + 1 === manifest.storageObjects.length) {
      log(`Storage ${index + 1}/${manifest.storageObjects.length}`);
    }
  }
  manifest.status = "uploaded";
  manifest.updatedAt = new Date().toISOString();
  await journal();
}
