import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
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

/** One target for every operation. The publisher uses the S3 conditional
 * request and compares the complete direct and public representations. */
export function r2PublisherStorage(env: NodeJS.ProcessEnv): StoragePort {
  const target = r2PublisherTarget(env);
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
