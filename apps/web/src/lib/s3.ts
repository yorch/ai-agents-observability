import {
  getS3Client as queriesGetS3Client,
  streamTranscript as queriesStreamTranscript,
} from '@ai-agents-observability/queries/s3';
import type { S3Client } from '@aws-sdk/client-s3';

import { getConfig } from '@/lib/config';

// Supplies web's validated config to `packages/queries/src/s3.ts`, which takes
// its settings as an argument. Call sites are unchanged.
export function getS3Client(): S3Client {
  return queriesGetS3Client(getConfig());
}

export function streamTranscript(s3: S3Client, key: string): Promise<ReadableStream<Uint8Array>> {
  return queriesStreamTranscript(s3, getConfig(), key);
}
