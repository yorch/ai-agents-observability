import type { Event } from '@ai-agents-observability/schemas';

import { buildBatchEnvelope } from '../flusher';
import { buildZstdBody } from '../shipper';
import { getIngestBaseUrl, isRedirect, jsonObjectBody, notIngestMessage } from './ingest';

export type ServerReadyResult = { ok: true } | { ok: false; message: string };

/** Wall-clock bound on one import event batch. Matches the flusher's. */
const IMPORT_BATCH_TIMEOUT_MS = 30_000;

/** The request's own timeout, plus the caller's signal when there is one. */
function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * Bound for one transcript upload, scaled to the payload so a large import does
 * not abort a legitimately slow transfer. 1 MB/s is a deliberately pessimistic
 * floor for a link that is working at all; the 60s minimum covers connection
 * setup plus the server's own redaction and recompression.
 */
function transcriptTimeoutMs(bytes: number): number {
  return Math.max(60_000, Math.ceil((bytes / (1024 * 1024)) * 1_000 * 2));
}

/**
 * GET /health — verifies the ingest server is reachable and running.
 * Call before starting a large import to fail fast rather than processing thousands of events
 * only to have them rejected at the network layer.
 *
 * Uses /health (liveness, no DB work) rather than /readyz (readiness, probes DB + S3)
 * because the hook CLI runs on untrusted developer machines and /readyz is not exposed
 * through the production reverse proxy's allowlist. The first POST /v1/events batch
 * will surface any DB/S3 issues.
 */
export async function checkServerReady(
  ingestBaseUrl: string = getIngestBaseUrl(),
): Promise<ServerReadyResult> {
  try {
    const res = await fetch(`${ingestBaseUrl}/health`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      return { ok: true };
    }
    if (isRedirect(res)) {
      return { message: notIngestMessage(res), ok: false };
    }
    return { message: `Server not ready (${res.status}). Check server logs.`, ok: false };
  } catch (err) {
    return {
      message: `Cannot reach ingest server at ${ingestBaseUrl}: ${(err as Error).message}`,
      ok: false,
    };
  }
}

export type BatchResult = {
  accepted: number;
  deduped: number;
  rejected: number;
};

/**
 * POST one batch of events to /v1/events.
 * Returns parsed BatchResult on 2xx.
 * Throws AuthError (a custom Error subclass) on 401 — caller should abort.
 * Throws on network error, 5xx, or an answer that is not ingest's (caller decides
 *   retry strategy).
 * On 4xx (non-401): returns { accepted:0, deduped:0, rejected: events.length }
 *   (bad data the server won't accept — log and continue).
 */
export async function postEventBatch(
  events: Event[],
  jwt: string,
  ingestBaseUrl: string = getIngestBaseUrl(),
  /** Aborted when the caller loses its delivery lease: the POST stops with it. */
  signal?: AbortSignal,
): Promise<BatchResult> {
  const body = JSON.stringify(buildBatchEnvelope(events));
  const res = await fetch(`${ingestBaseUrl}/v1/events`, {
    body,
    headers: {
      Authorization: `Bearer ${jwt}`,
      'Content-Type': 'application/json',
    },
    method: 'POST',
    redirect: 'manual', // see notIngestMessage
    // Bun's fetch has no default timeout. Only the `/health` probe above was
    // bounded, which made this file look protected while both of its uploads
    // could hang forever — an import against a wedged server would sit here
    // with no output and no way to tell it from a slow one.
    signal: withTimeout(signal, IMPORT_BATCH_TIMEOUT_MS),
  });

  if (res.status === 401) {
    throw new AuthError('Unauthorized (401) — re-run `aiot login`');
  }
  if (res.status >= 500) {
    throw new Error(`Server error ${res.status}`);
  }
  if (res.status >= 400) {
    // Bad data — accept/dedup/reject all as rejected
    return { accepted: 0, deduped: 0, rejected: events.length };
  }

  const data = res.ok ? await jsonObjectBody(res) : null;
  if (typeof data?.accepted !== 'number') {
    throw new Error(notIngestMessage(res));
  }
  const count = (value: unknown): number => (typeof value === 'number' ? value : 0);
  return {
    accepted: data.accepted,
    deduped: count(data.deduped),
    rejected: count(data.rejected),
  };
}

/** Thrown on 401 from the server — the import command should abort on this. */
export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

// Must match the bodyLimit on POST /v1/transcripts/:id in apps/ingest
const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;

export type UploadResult =
  | { ok: true; bytes: number }
  | { ok: false; reason: 'session_not_found' | 'skipped' | 'error' | 'aborted'; message: string };

/**
 * Upload a session transcript via buildZstdBody() → POST /v1/transcripts/{sessionId}.
 * The raw transcript is NEVER sent — buildZstdBody() redacts + compresses first.
 *
 * Returns { ok: true } on a 2xx that carries ingest's JSON.
 * Returns { ok: false, reason: 'session_not_found' } on 404 (events not yet created, or
 *   session empty — warn, don't retry).
 * Returns { ok: false, reason: 'skipped' } when the compressed body exceeds 16 MB.
 * Returns { ok: false, reason: 'error', message } on other failures.
 */
export async function uploadTranscript(
  sessionId: string,
  transcriptPath: string,
  jwt: string,
  ingestBaseUrl: string = getIngestBaseUrl(),
  /** Aborted when the caller loses its delivery lease: the upload stops with it. */
  signal?: AbortSignal,
): Promise<UploadResult> {
  let body: Uint8Array;
  let hash: string;
  try {
    ({ body, hash } = await buildZstdBody(transcriptPath));
  } catch (err) {
    return {
      message: `Failed to read/compress transcript: ${(err as Error).message}`,
      ok: false,
      reason: 'error',
    };
  }

  if (body.byteLength > MAX_TRANSCRIPT_BYTES) {
    return {
      message: `Compressed transcript (${body.byteLength} bytes) exceeds ${MAX_TRANSCRIPT_BYTES}-byte server limit — skipped`,
      ok: false,
      reason: 'skipped',
    };
  }

  try {
    const res = await fetch(`${ingestBaseUrl}/v1/transcripts/${sessionId}`, {
      body,
      headers: {
        Authorization: `Bearer ${jwt}`,
        'Content-Length': String(body.byteLength),
        'Content-Type': 'application/x-zstd',
        'X-Content-Hash': hash,
      },
      method: 'POST',
      redirect: 'manual', // see notIngestMessage
      // Derived, not constant, for the same reason as the shipper's: a large
      // transcript is legitimately slow, so the bound scales with the payload.
      // This one is not throttled, so the floor does the work in practice.
      signal: withTimeout(signal, transcriptTimeoutMs(body.byteLength)),
    });

    if (isRedirect(res) || (res.ok && (await jsonObjectBody(res)) === null)) {
      return { message: notIngestMessage(res), ok: false, reason: 'error' };
    }
    if (res.ok) {
      return { bytes: body.byteLength, ok: true };
    }
    if (res.status === 404) {
      return {
        message: `Session ${sessionId} not found on server (events may all be duplicates or session was empty)`,
        ok: false,
        reason: 'session_not_found',
      };
    }
    return { message: `Server returned ${res.status}`, ok: false, reason: 'error' };
  } catch (err) {
    if (signal?.aborted) {
      // Our own stop (a lost lease), not the network's doing: no "network error".
      return { message: 'stopped: delivery lease lost', ok: false, reason: 'aborted' };
    }
    return { message: `Network error: ${(err as Error).message}`, ok: false, reason: 'error' };
  }
}
