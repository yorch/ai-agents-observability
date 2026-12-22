import { Readable } from 'node:stream';
import { createZstdDecompress } from 'node:zlib';
import { GetObjectCommand, HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';

/** The S3 settings the host supplies; this package never reads the environment. */
export interface S3Config {
  s3AccessKeyId: string;
  s3Bucket: string;
  s3Endpoint?: string | undefined;
  s3Region: string;
  s3SecretAccessKey: string;
}

export function getS3Client(config: S3Config): S3Client {
  const { s3AccessKeyId, s3Endpoint, s3Region, s3SecretAccessKey } = config;
  return new S3Client({
    credentials: { accessKeyId: s3AccessKeyId, secretAccessKey: s3SecretAccessKey },
    ...(s3Endpoint ? { endpoint: s3Endpoint } : {}),
    forcePathStyle: true,
    region: s3Region,
  });
}

export const BUCKET_PROBE_TIMEOUT_MS = 3_000;

/**
 * Rejects unless the bucket answers within `timeoutMs`, for boot checks and `/readyz`.
 *
 * Not `AbortSignal.timeout`: Bun drops that timer once the signal's last listener is removed,
 * and the SDK adds and removes one before it sends. A store that accepts the connection and
 * never answers then hangs the caller for good.
 */
export async function probeBucket(
  s3: S3Client,
  bucket: string,
  timeoutMs: number = BUCKET_PROBE_TIMEOUT_MS,
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`The object store did not answer within ${timeoutMs} ms`)),
    timeoutMs,
  );
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }), { abortSignal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Opens the transcript object and returns a web ReadableStream of the
 * *decompressed* NDJSON, decompressing on the fly rather than buffering the
 * whole object in memory. The `GetObjectCommand` is awaited first, so a missing
 * object / bad credentials still rejects before any response headers are sent;
 * a corruption discovered mid-stream surfaces as a stream error (the browser
 * viewer tolerates a truncated tail — partial lines render as `raw`).
 */
export async function streamTranscript(
  s3: S3Client,
  config: Pick<S3Config, 's3Bucket'>,
  key: string,
): Promise<ReadableStream<Uint8Array>> {
  const obj = await s3.send(
    new GetObjectCommand({
      Bucket: config.s3Bucket,
      Key: key,
    }),
  );

  if (!obj.Body) {
    throw new Error('Empty body from S3');
  }

  // AWS SDK v3 returns a ChecksumStream (Node.js Readable) in Node/Bun runtimes,
  // not a Web ReadableStream — fromWeb() would throw. Only convert if needed.
  const source =
    obj.Body instanceof Readable
      ? obj.Body
      : Readable.fromWeb(obj.Body as unknown as import('stream/web').ReadableStream);
  const decompressor = createZstdDecompress();
  // `.pipe` does not forward source errors to the destination — wire them up so
  // an S3 read failure tears down the decompressor (and thus the HTTP response)
  // instead of hanging.
  source.on('error', (err) => decompressor.destroy(err));
  source.pipe(decompressor);

  return Readable.toWeb(decompressor) as unknown as ReadableStream<Uint8Array>;
}
