// Garbage collection (DESIGN 1.4, 2.2). Pure delete functions plus a runner that
// takes a transaction-scoped advisory lock (a session-level lock can be taken on one
// pooled connection and "released" on another; F30).

import type { DbOrTx } from './db';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export const GC_RETENTION = {
  /** Clients that never completed a consent are removed after 14 days. */
  idleClientMs: 14 * DAY_MS,
  /** Expired requests, codes and confirmations are removed after 1 hour. */
  shortLivedMs: HOUR_MS,
  /** Expired token rows are removed after 7 days. */
  tokensMs: 7 * DAY_MS,
} as const;

export type GcStepName = StepName;

export type GcResult = {
  requests: number;
  codes: number;
  confirmations: number;
  tokens: number;
  clients: number;
  /** Steps that threw this pass (the other steps still ran); absent when all succeeded. */
  failedSteps?: StepName[];
};

type StepName = 'requests' | 'codes' | 'confirmations' | 'tokens' | 'clients';

/** Rows deleted per statement and per transaction, so nothing is unbounded. */
export const GC_BATCH_SIZE = 1000;
/** Wall-clock budget of one GC pass; the next pass resumes where this one stopped. */
export const GC_MAX_RUN_MS = 45_000;
/** Interactive-transaction timeout of ONE batch (each holds the advisory lock only that long). */
export const GC_TX_TIMEOUT_MS = 15_000;

type BatchOpts = { batchSize?: number };

const cutoffShort = (now: Date) => new Date(now.getTime() - GC_RETENTION.shortLivedMs);

/** One batch of expired authorization requests. Returns the number deleted. */
export async function gcAuthorizationRequestsBatch(
  db: DbOrTx,
  now: Date,
  size = GC_BATCH_SIZE,
): Promise<number> {
  const rows = await db.oAuthAuthorizationRequest.findMany({
    select: { id: true },
    take: size,
    where: { expiresAt: { lt: cutoffShort(now) } },
  });
  if (rows.length === 0) {
    return 0;
  }
  const res = await db.oAuthAuthorizationRequest.deleteMany({
    where: { id: { in: rows.map((r) => r.id) } },
  });
  return res.count;
}

/** One batch of expired authorization codes. */
export async function gcAuthorizationCodesBatch(
  db: DbOrTx,
  now: Date,
  size = GC_BATCH_SIZE,
): Promise<number> {
  const rows = await db.oAuthAuthorizationCode.findMany({
    select: { id: true },
    take: size,
    where: { expiresAt: { lt: cutoffShort(now) } },
  });
  if (rows.length === 0) {
    return 0;
  }
  const res = await db.oAuthAuthorizationCode.deleteMany({
    where: { id: { in: rows.map((r) => r.id) } },
  });
  return res.count;
}

/** One batch of expired confirmations. */
export async function gcConfirmationsBatch(
  db: DbOrTx,
  now: Date,
  size = GC_BATCH_SIZE,
): Promise<number> {
  const rows = await db.oAuthConfirmation.findMany({
    select: { id: true },
    take: size,
    where: { expiresAt: { lt: cutoffShort(now) } },
  });
  if (rows.length === 0) {
    return 0;
  }
  const res = await db.oAuthConfirmation.deleteMany({
    where: { id: { in: rows.map((r) => r.id) } },
  });
  return res.count;
}

/**
 * One batch of token rows that expired more than 7 days ago, as ONE set-based
 * statement (no id list is bound, so no parameter limit applies). Every row is
 * independent: the family's absolute deadline lives on each row
 * (`absolute_expires_at`), so nothing has to outlive its own expiry to anchor a family.
 * The predicate is a range on `oauth_tokens_expires_at_idx` taken oldest first, and
 * deleted rows leave the index, so a batch costs O(rows deleted) however many live or
 * recently expired rows the table holds (REVIEW-final N1).
 */
export async function gcTokensBatch(db: DbOrTx, now: Date, size = GC_BATCH_SIZE): Promise<number> {
  const cutoff = new Date(now.getTime() - GC_RETENTION.tokensMs);
  return (db as unknown as RawExec).$executeRaw`
    DELETE FROM oauth_tokens
     WHERE id IN (
       SELECT id FROM oauth_tokens
        WHERE expires_at < ${cutoff}
        ORDER BY expires_at
        LIMIT ${size})`;
}

/**
 * One batch of clients registered > 14 days ago that never got a consent, token, code,
 * confirmation or IN-FLIGHT authorization request (deleting one mid-flow would cascade
 * the request away and fail the consent insert; REVIEW-db M3).
 */
export async function gcIdleClientsBatch(
  db: DbOrTx,
  now: Date,
  size = GC_BATCH_SIZE,
): Promise<number> {
  const where = {
    authorizationCodes: { none: {} },
    authorizationRequests: { none: {} },
    confirmations: { none: {} },
    consents: { none: {} },
    createdAt: { lt: new Date(now.getTime() - GC_RETENTION.idleClientMs) },
    lastUsedAt: null,
    tokens: { none: {} },
  };
  const rows = await db.oAuthClient.findMany({ select: { id: true }, take: size, where });
  if (rows.length === 0) {
    return 0;
  }
  const res = await db.oAuthClient.deleteMany({
    where: { ...where, id: { in: rows.map((r) => r.id) } },
  });
  return res.count;
}

type BatchFn = (db: DbOrTx, now: Date, size: number) => Promise<number>;

/** Run a batch function to exhaustion (or the deadline) on one handle. */
async function drain(
  fn: BatchFn,
  db: DbOrTx,
  now: Date,
  size: number,
  deadlineMs?: number,
): Promise<number> {
  const started = Date.now();
  let total = 0;
  for (;;) {
    if (deadlineMs !== undefined && Date.now() - started > deadlineMs) {
      return total;
    }
    const n = await fn(db, now, size);
    total += n;
    if (n < size) {
      return total;
    }
  }
}

export const gcAuthorizationRequests = (db: DbOrTx, now: Date, o: BatchOpts = {}) =>
  drain(gcAuthorizationRequestsBatch, db, now, o.batchSize ?? GC_BATCH_SIZE);
export const gcAuthorizationCodes = (db: DbOrTx, now: Date, o: BatchOpts = {}) =>
  drain(gcAuthorizationCodesBatch, db, now, o.batchSize ?? GC_BATCH_SIZE);
export const gcConfirmations = (db: DbOrTx, now: Date, o: BatchOpts = {}) =>
  drain(gcConfirmationsBatch, db, now, o.batchSize ?? GC_BATCH_SIZE);
export const gcIdleClients = (db: DbOrTx, now: Date, o: BatchOpts = {}) =>
  drain(gcIdleClientsBatch, db, now, o.batchSize ?? GC_BATCH_SIZE);

/** Delete expired token rows in bounded set-based batches. */
export function gcTokens(
  db: DbOrTx,
  now: Date,
  opts: { batchSize?: number; deadlineMs?: number } = {},
): Promise<number> {
  return drain(gcTokensBatch, db, now, opts.batchSize ?? GC_BATCH_SIZE, opts.deadlineMs);
}

/** All steps on one handle (tests, scripts). Production uses {@link runGcWithLock}. */
export async function gcOAuth(db: DbOrTx, now: Date = new Date()): Promise<GcResult> {
  const result: GcResult = { clients: 0, codes: 0, confirmations: 0, requests: 0, tokens: 0 };
  const steps: [StepName, () => Promise<number>][] = [
    ['requests', () => gcAuthorizationRequests(db, now)],
    ['codes', () => gcAuthorizationCodes(db, now)],
    ['confirmations', () => gcConfirmations(db, now)],
    ['tokens', () => gcTokens(db, now, { deadlineMs: GC_MAX_RUN_MS })],
    ['clients', () => gcIdleClients(db, now)],
  ];
  for (const [name, run] of steps) {
    try {
      result[name] = await run();
    } catch {
      result.failedSteps = [...(result.failedSteps ?? []), name];
    }
  }
  return result;
}

type LockableClient = {
  $transaction<T>(
    fn: (tx: DbOrTx) => Promise<T>,
    options?: { timeout?: number; maxWait?: number },
  ): Promise<T>;
};

const STEPS: readonly (readonly [StepName, BatchFn])[] = [
  ['requests', gcAuthorizationRequestsBatch],
  ['codes', gcAuthorizationCodesBatch],
  ['confirmations', gcConfirmationsBatch],
  ['tokens', gcTokensBatch],
  ['clients', gcIdleClientsBatch],
];

/**
 * Run GC with one SHORT transaction per bounded batch, each taking
 * `pg_try_advisory_xact_lock(hashtext('job:mcp-oauth-gc'))` itself (transaction-scoped,
 * so it cannot leak across pooled connections; F30). A failing batch never rolls back
 * earlier batches, and no transaction runs near the pool's statement timeout. Returns
 * null when another replica holds the lock before any work was done; a lock lost
 * between batches ends the pass with the counts so far. The pass stops at
 * {@link GC_MAX_RUN_MS}; the next pass resumes.
 */
export async function runGcWithLock(
  db: LockableClient & DbOrTx,
  now: Date = new Date(),
  opts: {
    batchSize?: number;
    maxRunMs?: number;
    /** Called with the step name and error when a step throws (the pass continues). */
    onStepError?: (step: StepName, err: unknown) => void;
  } = {},
): Promise<GcResult | null> {
  const size = opts.batchSize ?? GC_BATCH_SIZE;
  const started = Date.now();
  const budget = opts.maxRunMs ?? GC_MAX_RUN_MS;
  const result: GcResult = { clients: 0, codes: 0, confirmations: 0, requests: 0, tokens: 0 };
  let worked = false;
  for (const [name, fn] of STEPS) {
    // Each step has its own try: a failing token step must never stop the idle-client
    // (or any other) cleanup that follows it (REVIEW-final N1/M3).
    try {
      for (;;) {
        if (Date.now() - started > budget) {
          return result;
        }
        const out = await db.$transaction(
          async (tx) => {
            const rows = await (tx as unknown as RawQuery).$queryRaw<{ locked: boolean }[]>`
              SELECT pg_try_advisory_xact_lock(hashtext('job:mcp-oauth-gc')) AS locked`;
            if (!rows[0]?.locked) {
              return null;
            }
            return fn(tx, now, size);
          },
          { maxWait: 10_000, timeout: GC_TX_TIMEOUT_MS },
        );
        if (out === null) {
          return worked ? result : null;
        }
        worked = true;
        result[name] += out;
        if (out < size) {
          break;
        }
      }
    } catch (err) {
      result.failedSteps = [...(result.failedSteps ?? []), name];
      opts.onStepError?.(name, err);
    }
  }
  return result;
}

type RawQuery = {
  $queryRaw<T>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T>;
};
type RawExec = {
  $executeRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<number>;
};
