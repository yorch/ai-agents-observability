import { NextResponse } from 'next/server';

import { logger } from './logger';
import { getRequestId } from './request-context';
import { getS3Client, streamTranscript } from './s3';

/** S3 says "no such object" as an error name or a bare 404, depending on the store. */
function isMissingObject(err: unknown): boolean {
  const e = err as { $metadata?: { httpStatusCode?: number }; name?: string } | null;
  return e?.name === 'NoSuchKey' || e?.name === 'NotFound' || e?.$metadata?.httpStatusCode === 404;
}

/**
 * Streams one stored transcript. The caller has already authorised and audited the read. Storage
 * errors are logged, never echoed: their text names internal endpoints.
 */
export async function transcriptResponse(
  route: string,
  sessionId: string,
  s3Key: string,
): Promise<NextResponse> {
  try {
    const stream = await streamTranscript(getS3Client(), s3Key);
    return new NextResponse(stream, { headers: { 'Content-Type': 'application/x-ndjson' } });
  } catch (err) {
    logger.error({ err, reqId: getRequestId(), sessionId }, `${route}.stream_failed`);
    return isMissingObject(err)
      ? new NextResponse('Not found', { status: 404 })
      : new NextResponse('Transcript is unavailable right now', { status: 500 });
  }
}
