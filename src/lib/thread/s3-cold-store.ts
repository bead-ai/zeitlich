/** The S3 implementation of {@link ColdThreadStore}. */

import { getActivityContext } from '../activity.ts';
import type { ColdThreadStore, ThreadSnapshot } from './cold-store.ts';

import type { S3Client } from '@aws-sdk/client-s3';
import { promisify } from 'node:util';
import { gunzip as gunzipCb, gzip as gzipCb } from 'node:zlib';

// Async zlib so gzip/gunzip don't block the worker's event loop
// during compression of large snapshots.
const gzipAsync = promisify(gzipCb);
const gunzipAsync = promisify(gunzipCb);

// Loaded on first use: both packages are optional peers, and the root entry
// exports this module.
const loadS3 = () => import('@aws-sdk/client-s3');
const loadUpload = () => import('@aws-sdk/lib-storage');

/**
 * Alias for `@aws-sdk/client-s3`'s `S3Client`. The built-in store
 * calls `send(...)` and accesses `client.config` (read by
 * `@aws-sdk/lib-storage`'s `Upload`) — a duck-type with just `send`
 * is not sufficient.
 */
export type S3LikeClient = S3Client;

/** Configuration for the built-in S3 cold store. */
export interface S3ColdStoreConfig {
  /** An `@aws-sdk/client-s3` `S3Client`. */
  s3: S3LikeClient;
  /** S3 bucket that holds the archive. */
  bucket: string;
  /**
   * Optional key prefix applied to every object. The final key layout
   * is `${prefix}/${threadKey}/${threadId}.json[.gz]` with leading
   * slashes stripped. Defaults to `"threads"`.
   */
  prefix?: string;
  /**
   * Gzip the JSON payload before uploading and assume gzip on read.
   * Defaults to `true` — message lists are highly compressible.
   */
  gzip?: boolean;
  /**
   * Optional `Content-Type` override. Defaults to
   * `application/json` (or `application/gzip` when `gzip: true`).
   */
  contentType?: string;
}

function joinKey(parts: string[]): string {
  return parts
    .map((p) => p.replace(/^\/+|\/+$/g, ''))
    .filter((p) => p.length > 0)
    .join('/');
}

function buildKey(
  prefix: string | undefined,
  threadKey: string,
  threadId: string,
  gzip: boolean,
): string {
  const ext = gzip ? 'json.gz' : 'json';
  return joinKey([prefix ?? 'threads', threadKey, `${threadId}.${ext}`]);
}

async function streamToBuffer(
  body: unknown,
  onChunk?: () => void,
): Promise<Buffer> {
  if (body == null) return Buffer.alloc(0);
  if (body instanceof Uint8Array) return Buffer.from(body);
  // Prefer async iteration so `onChunk` fires per chunk. Node S3
  // bodies (`SdkStream<Readable>`) iterate; bulk-read fallbacks
  // below cover browser body shapes.
  if (
    typeof (body as { [Symbol.asyncIterator]?: unknown })[
      Symbol.asyncIterator
    ] === 'function'
  ) {
    const chunks: Buffer[] = [];
    for await (const chunk of body as AsyncIterable<Buffer | Uint8Array>) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      onChunk?.();
    }
    return Buffer.concat(chunks);
  }
  if (
    typeof (body as { transformToByteArray?: () => Promise<Uint8Array> })
      .transformToByteArray === 'function'
  ) {
    const bytes = await (
      body as { transformToByteArray: () => Promise<Uint8Array> }
    ).transformToByteArray();
    return Buffer.from(bytes);
  }
  if (
    typeof (body as { arrayBuffer?: () => Promise<ArrayBuffer> })
      .arrayBuffer === 'function'
  ) {
    const ab = await (
      body as { arrayBuffer: () => Promise<ArrayBuffer> }
    ).arrayBuffer();
    return Buffer.from(ab);
  }
  return Buffer.alloc(0);
}

/**
 * Build an S3-backed {@link ColdThreadStore}.
 *
 * One object per thread at
 * `${prefix}/${threadKey}/${threadId}.json[.gz]`, JSON-encoded and
 * gzip-compressed by default. The consumer owns the `S3Client`
 * instance, so credentials, region, and endpoint configuration live
 * outside zeitlich.
 *
 * @example
 * ```typescript
 * import { S3Client } from "@aws-sdk/client-s3";
 * import { createS3ColdStore } from "zeitlich";
 *
 * const coldStore = createS3ColdStore({
 *   s3: new S3Client({ region: "us-east-1" }),
 *   bucket: "my-threads",
 *   prefix: "prod/threads",
 * });
 * ```
 */
export function createS3ColdStore(config: S3ColdStoreConfig): ColdThreadStore {
  const { s3, bucket, prefix, gzip = true } = config;
  const contentType =
    config.contentType ?? (gzip ? 'application/gzip' : 'application/json');

  return {
    async read(
      threadKey: string,
      threadId: string,
    ): Promise<ThreadSnapshot | null> {
      const Key = buildKey(prefix, threadKey, threadId, gzip);
      const { GetObjectCommand } = await loadS3();

      try {
        const resp = (await s3.send(
          new GetObjectCommand({ Bucket: bucket, Key }),
        )) as { Body?: unknown };
        const { heartbeat } = getActivityContext();
        const buf = await streamToBuffer(resp.Body, heartbeat);
        const json = gzip
          ? (await gunzipAsync(buf)).toString('utf8')
          : buf.toString('utf8');
        return JSON.parse(json) as ThreadSnapshot;
      } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
      }
    },

    async write(
      threadKey: string,
      threadId: string,
      snapshot: ThreadSnapshot,
    ): Promise<void> {
      const Key = buildKey(prefix, threadKey, threadId, gzip);
      const json = JSON.stringify(snapshot);
      const body = gzip ? await gzipAsync(Buffer.from(json, 'utf8')) : json;

      const { Upload } = await loadUpload();
      const upload = new Upload({
        client: s3,
        params: { Bucket: bucket, Key, Body: body, ContentType: contentType },
      });

      // Heartbeat per S3 part completion so a stalled upload trips
      // `heartbeatTimeout` instead of `startToCloseTimeout`.
      const { heartbeat } = getActivityContext();
      if (heartbeat) upload.on('httpUploadProgress', heartbeat);

      await upload.done();
    },

    async delete(threadKey: string, threadId: string): Promise<void> {
      const Key = buildKey(prefix, threadKey, threadId, gzip);

      const { DeleteObjectCommand } = await loadS3();
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key }));
    },
  };
}

function isNotFound(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as {
    name?: string;
    Code?: string;
    code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return (
    e.name === 'NoSuchKey' ||
    e.Code === 'NoSuchKey' ||
    e.code === 'NoSuchKey' ||
    e.name === 'NotFound' ||
    e.$metadata?.httpStatusCode === 404
  );
}
