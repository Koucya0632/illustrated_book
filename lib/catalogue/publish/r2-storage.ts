import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { CHUBU01 } from "../../storage/chubu01-media";
import { japanReleaseMediaDirectory } from "../../storage/japan-release-media";
import type { JapanTravelRelease } from "../japan-releases";
import type { ReleaseBucket, StoragePort } from "./storage";

export function r2PublisherTarget(env: NodeJS.ProcessEnv) {
  const accountId = env.R2_ACCOUNT_ID ?? "";
  const bucket = env.R2_BUCKET ?? "";
  if (!/^[a-f0-9]{32}$/.test(accountId) || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new Error("publisher requires a valid R2 account and bucket");
  }
  const endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
  if ((env.R2_ENDPOINT && env.R2_ENDPOINT !== endpoint) ||
      (env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_ACCOUNT_ID !== accountId)) {
    throw new Error("publisher R2 endpoint or account differs from the configured account");
  }
  const publicBase = (env.NEXT_PUBLIC_ASSET_BASE_URL ?? "").replace(/\/+$/, "");
  const url = new URL(publicBase);
  if (url.protocol !== "https:" || url.origin !== publicBase) {
    throw new Error("publisher requires a canonical HTTPS asset origin");
  }
  return { backend: "r2" as const, accountId, bucket, endpoint, publicBase, forcePathStyle: env.R2_FORCE_PATH_STYLE === "true" };
}

type LockRule = { enabled?: unknown; prefix?: unknown; condition?: { type?: unknown } };

async function readR2LockRules(
  target: ReturnType<typeof r2PublisherTarget>,
  lockReadToken: string | undefined,
): Promise<LockRule[]> {
  if (!lockReadToken) throw new Error("publisher requires an R2 lock configuration read token");
  const url = `https://api.cloudflare.com/client/v4/accounts/${target.accountId}/r2/buckets/${target.bucket}/lock`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${lockReadToken}` },
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`publisher could not read R2 bucket lock rules (HTTP ${response.status})`);
  const body = await response.json() as {
    success?: unknown;
    result?: { rules?: LockRule[] };
  };
  const rules = body?.result?.rules;
  if (body?.success !== true || !Array.isArray(rules)) {
    throw new Error("publisher could not verify R2 bucket lock rules");
  }
  return rules;
}

/** The Chubu 01 scope is narrower than the generic per-object retention test.
 * A bucket-wide or ancestor lock could pass that test and affect maintenance
 * outside the two media directories. */
export async function verifyJapanRetentionScope(env: NodeJS.ProcessEnv, release: JapanTravelRelease | typeof CHUBU01) {
  const target = r2PublisherTarget(env);
  const rules = await readR2LockRules(target, env.R2_PUBLISHER_LOCK_READ_TOKEN?.trim());
  const directory = release === CHUBU01 ? `japan/${CHUBU01}/` : japanReleaseMediaDirectory(release);
  const expected = ["word-images", "word-audio"].map(bucket => `${bucket}/${directory}`);
  if (rules.some(rule => !rule || typeof rule.enabled !== "boolean")) {
    throw new Error("publisher could not verify the scope of an R2 bucket lock rule");
  }
  const enabled = rules.filter(rule => rule.enabled === true).map(rule => ({
    prefix: rule.prefix === undefined ? "" : rule.prefix,
    type: rule.condition?.type,
  }));
  for (const { prefix, type } of enabled) {
    if (typeof prefix !== "string" || (type !== "Indefinite" && type !== "Age" && type !== "Date")) {
      throw new Error("publisher could not verify the scope of an enabled R2 bucket lock rule");
    }
    if (expected.some(scope => scope !== prefix && scope.startsWith(prefix))) {
      throw new Error(`${release} retention extends outside the dedicated media prefixes`);
    }
  }
  for (const prefix of expected) {
    if (!enabled.some(rule => rule.prefix === prefix && rule.type === "Indefinite")) {
      throw new Error(`${release} is missing an enabled indefinite lock for ${prefix}`);
    }
  }
  return { bucket: target.bucket, publicBase: target.publicBase, verifiedPrefixes: expected };
}

export function verifyChubu01RetentionScope(env: NodeJS.ProcessEnv) {
  return verifyJapanRetentionScope(env, CHUBU01);
}

/** One target for every operation. The publisher uses the S3 conditional
 * request and compares the complete direct and public representations. */
export function r2PublisherStorage(env: NodeJS.ProcessEnv): StoragePort {
  const target = r2PublisherTarget(env);
  const lockReadToken = env.R2_PUBLISHER_LOCK_READ_TOKEN?.trim();
  const { R2_ACCESS_KEY_ID: accessKeyId, R2_SECRET_ACCESS_KEY: secretAccessKey } = env;
  let client: S3Client | undefined;
  const s3 = () => {
    if (!accessKeyId || !secretAccessKey) throw new Error("publisher R2 S3 credentials are required");
    return client ??= new S3Client({
      endpoint: target.endpoint,
      region: "auto",
      forcePathStyle: target.forcePathStyle,
      maxAttempts: 1,
      credentials: { accessKeyId, secretAccessKey },
    });
  };
  const options = () => ({ abortSignal: AbortSignal.timeout(10_000) });
  const publicUrl = (bucket: ReleaseBucket, path: string) =>
    `${target.publicBase}/${bucket}/${path.split("/").map(encodeURIComponent).join("/")}`;
  return {
    async assertRetention(objects) {
      const rules = await readR2LockRules(target, lockReadToken);
      const prefixes = rules.flatMap((rule) => {
        if (rule?.enabled !== true || rule.condition?.type !== "Indefinite") return [];
        if (rule.prefix === undefined) return [""];
        return typeof rule.prefix === "string" ? [rule.prefix] : [];
      });
      for (const object of objects) {
        const key = objectKey(object.url, target.publicBase);
        if (key !== `${object.bucket}/${object.storagePath}` || !prefixes.some((prefix) => key.startsWith(prefix))) {
          throw new Error(`publisher R2 object lacks enabled indefinite retention: ${object.key}`);
        }
      }
    },
    async list(bucket) {
      const prefix = `${bucket}/`;
      const paths: string[] = [];
      const tokens = new Set<string>();
      let token: string | undefined;
      do {
        const page = await s3().send(new ListObjectsV2Command({
          Bucket: target.bucket, Prefix: prefix, ContinuationToken: token,
        }), options());
        for (const { Key } of page.Contents ?? []) {
          if (!Key?.startsWith(prefix)) throw new Error("publisher R2 list returned an unexpected path");
          paths.push(Key.slice(prefix.length));
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
        if (page.IsTruncated && (!token || tokens.has(token))) {
          throw new Error("publisher R2 list returned an invalid continuation token");
        }
        if (token) tokens.add(token);
      } while (token);
      return paths;
    },
    async put(bucket, path, bytes, contentType) {
      const url = publicUrl(bucket, path);
      const key = objectKey(url, target.publicBase);
      await s3().send(new PutObjectCommand({
        Bucket: target.bucket, Key: key, Body: bytes, ContentType: contentType,
        CacheControl: "public, max-age=31536000, immutable", IfNoneMatch: "*",
      }), options());
      return url;
    },
    async fetch(url) {
      const key = objectKey(url, target.publicBase);
      const direct = await s3().send(new GetObjectCommand({ Bucket: target.bucket, Key: key }), options());
      if (!direct.Body) throw new Error("publisher R2 object body is missing");
      const bytes = Buffer.from(await direct.Body.transformToByteArray());
      const response = await fetch(url, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10_000) });
      const contentType = response.headers.get("content-type");
      if (!response.ok || !bytes.equals(Buffer.from(await response.arrayBuffer())) ||
          direct.ContentType !== contentType) {
        throw new Error("publisher R2 direct and public responses differ");
      }
      return { status: response.status, contentType, bytes };
    },
  };
}

function objectKey(url: string, publicBase: string): string {
  // Inspect the undecoded path before URL parsing can normalize dot segments.
  if (!url.startsWith(`${publicBase}/`) || /[?#\\]/.test(url)) {
    throw new Error("publisher R2 public URL differs from its target");
  }
  const [bucket, ...segments] = url.slice(publicBase.length + 1).split("/").map(decodeURIComponent);
  if ((bucket !== "word-images" && bucket !== "word-audio") ||
      segments.length === 0 || segments.some((part) => !part || part === "." || part === ".." || /[/\\]/.test(part))) {
    throw new Error("publisher R2 object key is invalid");
  }
  return [bucket, ...segments].join("/");
}
