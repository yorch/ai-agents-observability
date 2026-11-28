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

export type GcResult = {
  requests: number;
  codes: number;
  confirmations: number;
  tokens: number;
  clients: number;
};

export async function gcAuthorizationRequests(db: DbOrTx, now: Date): Promise<number> {
  const res = await db.oAuthAuthorizationRequest.deleteMany({
    where: { expiresAt: { lt: new Date(now.getTime() - GC_RETENTION.shortLivedMs) } },
  });
  return res.count;
}

export async function gcAuthorizationCodes(db: DbOrTx, now: Date): Promise<number> {
  const res = await db.oAuthAuthorizationCode.deleteMany({
    where: { expiresAt: { lt: new Date(now.getTime() - GC_RETENTION.shortLivedMs) } },
  });
  return res.count;
}

export async function gcConfirmations(db: DbOrTx, now: Date): Promise<number> {
  const res = await db.oAuthConfirmation.deleteMany({
    where: { expiresAt: { lt: new Date(now.getTime() - GC_RETENTION.shortLivedMs) } },
  });
  return res.count;
}

/**
 * Delete token rows that expired more than 7 days ago. A family that still has a
 * live (or recently expired) refresh row keeps ALL its rows: the family's first row
 * anchors its absolute lifetime, so it must outlive its own sliding expiry.
 */
export async function gcTokens(db: DbOrTx, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - GC_RETENTION.tokensMs);
  const alive = await db.oAuthToken.findMany({
    distinct: ['familyId'],
    select: { familyId: true },
    where: { expiresAt: { gte: cutoff } },
  });
  const res = await db.oAuthToken.deleteMany({
    where: {
      expiresAt: { lt: cutoff },
      ...(alive.length > 0 ? { familyId: { notIn: alive.map((f) => f.familyId) } } : {}),
    },
  });
  return res.count;
}

/** Clients registered > 14 days ago that never got a consent, token or code. */
export async function gcIdleClients(db: DbOrTx, now: Date): Promise<number> {
  const res = await db.oAuthClient.deleteMany({
    where: {
      authorizationCodes: { none: {} },
      consents: { none: {} },
      createdAt: { lt: new Date(now.getTime() - GC_RETENTION.idleClientMs) },
      lastUsedAt: null,
      tokens: { none: {} },
    },
  });
  return res.count;
}

export async function gcOAuth(db: DbOrTx, now: Date = new Date()): Promise<GcResult> {
  return {
    clients: await gcIdleClients(db, now),
    codes: await gcAuthorizationCodes(db, now),
    confirmations: await gcConfirmations(db, now),
    requests: await gcAuthorizationRequests(db, now),
    tokens: await gcTokens(db, now),
  };
}

type LockableClient = {
  $transaction<T>(fn: (tx: DbOrTx) => Promise<T>): Promise<T>;
};

/**
 * Run GC under `pg_try_advisory_xact_lock(hashtext('job:mcp-oauth-gc'))` inside one
 * transaction. Returns null when another replica holds the lock.
 */
export async function runGcWithLock(
  db: LockableClient & DbOrTx,
  now: Date = new Date(),
): Promise<GcResult | null> {
  return db.$transaction(async (tx) => {
    const rows = await (tx as unknown as RawQuery).$queryRaw<{ locked: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(hashtext('job:mcp-oauth-gc')) AS locked`;
    if (!rows[0]?.locked) {
      return null;
    }
    return gcOAuth(tx, now);
  });
}

type RawQuery = {
  $queryRaw<T>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T>;
};
