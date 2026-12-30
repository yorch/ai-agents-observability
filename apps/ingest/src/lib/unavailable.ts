// Telling "a service ingest depends on is down" from "this request is at fault".
//
// The hook counts a 500 against the payload that got it and deletes the payload after ten.
// So an outage must never answer 500: it answers 503, which costs a client nothing.

/** Prisma codes: no connection, a wrong or missing login or database, or no free connection. */
const PRISMA_CODES = new Set([
  'P1000',
  'P1001',
  'P1002',
  'P1003',
  'P1008',
  'P1010',
  'P1011',
  'P1017',
  'P2024',
  'P2037',
]);

/**
 * SQLSTATEs with the same meaning: connection exceptions, bad credentials, no such
 * database, a read-only (standby) server, no resources (connections, disk, memory),
 * and shutting down or starting up. Not 57014: a cancelled query can be the payload's doing.
 */
const SQLSTATE = /^(08...|28...|3D000|25006|53...|57P0[1-5])$/;

/** Socket errors, as Node and Bun spell them. They reach us from Postgres and from S3. */
const SOCKET_CODES = new Set([
  'ConnectionClosed',
  'ConnectionRefused',
  'EAI_AGAIN',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
]);

/** `pg` throws these as plain Errors without a code when a socket dies under a query. */
const PG_MESSAGE =
  /^(Connection terminated|Client has encountered a connection error|timeout exceeded when trying to connect)/;

type ErrorLike = {
  $fault?: unknown;
  $metadata?: { httpStatusCode?: unknown };
  cause?: unknown;
  code?: unknown;
  kind?: unknown;
  message?: unknown;
  meta?: { driverAdapterError?: unknown };
  originalCode?: unknown;
};

/** True when `err` says Postgres (or the object store) could not be reached or could not serve. */
export function isUnavailable(err: unknown): boolean {
  // Prisma keeps the driver's error at meta.driverAdapterError.cause (a raw query is always
  // P2010 on top), so follow both links. Bounded: `cause` can be a cycle.
  const queue: unknown[] = [err];
  for (let i = 0; i < queue.length && i < 10; i++) {
    const e = queue[i] as ErrorLike | null | undefined;
    if (typeof e !== 'object' || e === null) {
      continue;
    }
    for (const code of [e.code, e.originalCode]) {
      if (
        typeof code === 'string' &&
        (PRISMA_CODES.has(code) || SOCKET_CODES.has(code) || SQLSTATE.test(code))
      ) {
        return true;
      }
    }
    if (e.kind === 'DatabaseNotReachable') {
      return true;
    }
    // The object store answered, but with its own outage: an AWS SDK service error whose
    // fault is the server's (Garage without quorum says 503) or a throttle. Only socket
    // failures were recognised, so these became a 500, and the hook abandons a transcript
    // after ten of those. `$metadata` is on SDK errors alone, so no other 5xx-shaped
    // error is swept in.
    if (e.$fault === 'server') {
      return true;
    }
    const status = e.$metadata?.httpStatusCode;
    if (typeof status === 'number' && (status >= 500 || status === 429)) {
      return true;
    }
    if (typeof e.message === 'string') {
      if (PG_MESSAGE.test(e.message)) {
        return true;
      }
      // P2028 is also a transaction that ran too long, which a heavy batch can cause.
      if (e.code === 'P2028' && e.message.includes('Unable to start a transaction')) {
        return true;
      }
    }
    queue.push(e.cause, e.meta?.driverAdapterError);
  }
  return false;
}
