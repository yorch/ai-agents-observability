import { promisify } from 'node:util';
import { gunzip, zstdDecompress } from 'node:zlib';

import {
  createLineSplitter,
  createTranscriptParser,
  type ParsedLine,
} from '@ai-agents-observability/queries/transcript-parser';
import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import type { Logger } from 'pino';

const MAX_COMPRESSED_BYTES = 100 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 512 * 1024 * 1024;
const DECODE_CHUNK_BYTES = 1024 * 1024;

// The async forms: decompressing a large transcript must not stall request handling.
const zstdAsync = promisify(zstdDecompress);
const gunzipAsync = promisify(gunzip);

/**
 * Downloads one stored transcript and yields its lines through the shared parser, in order.
 * Null and errors as in {@link readTranscriptLines}.
 */
export async function readTranscript(
  s3: S3Client,
  bucket: string,
  key: string,
  logger?: Logger,
): Promise<Iterable<ParsedLine> | null> {
  const lines = await readTranscriptLines(s3, bucket, key, logger);
  return lines && parseLines(lines);
}

/**
 * The stored lines as text. For content use {@link readTranscript}; this is for a caller that
 * needs ids the shared parser does not model.
 *
 * Null when the object has no body, is too large or cannot be decompressed; a failed request
 * throws.
 */
export async function readTranscriptLines(
  s3: S3Client,
  bucket: string,
  key: string,
  logger?: Logger,
): Promise<Iterable<string> | null> {
  const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  if (!obj.Body) {
    return null;
  }
  const compressed = Buffer.from(await obj.Body.transformToByteArray());
  if (compressed.length > MAX_COMPRESSED_BYTES) {
    logger?.warn({ bytes: compressed.length, key }, 'Transcript too large, skipping');
    return null;
  }
  const limit = { maxOutputLength: MAX_DECOMPRESSED_BYTES };
  let bytes: Buffer;
  try {
    bytes = await zstdAsync(compressed, limit);
  } catch {
    try {
      bytes = await gunzipAsync(compressed, limit);
    } catch {
      logger?.warn({ key }, 'Failed to decompress transcript, skipping');
      return null;
    }
  }
  return splitLines(bytes);
}

function* splitLines(bytes: Buffer): Generator<string> {
  const splitter = createLineSplitter();
  const decoder = new TextDecoder('utf-8');
  for (let at = 0; at < bytes.length; at += DECODE_CHUNK_BYTES) {
    const chunk = decoder.decode(bytes.subarray(at, at + DECODE_CHUNK_BYTES), { stream: true });
    yield* splitter.push(chunk);
  }
  yield* splitter.push(decoder.decode());
  yield* splitter.end();
}

function* parseLines(lines: Iterable<string>): Generator<ParsedLine> {
  const parser = createTranscriptParser();
  for (const line of lines) {
    yield* parser.line(line);
  }
  yield* parser.end();
}
