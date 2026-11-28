// Token and family revocation primitives (DESIGN 1.7).

import { type DbOrTx, inTx, type Tx, writeAudit } from './db';

/** Revoke every row (refresh and access) of one family. Returns rows changed. */
export async function revokeFamilyRows(
  tx: Tx,
  familyId: string,
  reason: string,
  now: Date,
): Promise<number> {
  const res = await tx.oAuthToken.updateMany({
    data: { revokedAt: now, revokedReason: reason },
    where: { familyId, revokedAt: null },
  });
  return res.count;
}

/** Revoke every family a user holds for one client (consent revoked, client disabled). */
export async function revokeUserClientTokens(
  tx: Tx,
  userId: string,
  clientId: string,
  reason: string,
  now: Date,
): Promise<number> {
  const res = await tx.oAuthToken.updateMany({
    data: { revokedAt: now, revokedReason: reason },
    where: { clientId, revokedAt: null, userId },
  });
  return res.count;
}

/** Revoke everything a user holds (account deactivation). */
export async function revokeAllUserTokens(
  db: DbOrTx,
  userId: string,
  reason = 'user_deactivated',
  now: Date = new Date(),
): Promise<number> {
  const res = await db.oAuthToken.updateMany({
    data: { revokedAt: now, revokedReason: reason },
    where: { revokedAt: null, userId },
  });
  return res.count;
}

/**
 * User-initiated revoke of one family (the "Connections" page). The family must
 * belong to `userId`; otherwise nothing happens and false is returned.
 */
export async function revokeFamily(
  db: DbOrTx,
  input: { familyId: string; userId: string; reason?: string; now?: Date },
): Promise<boolean> {
  const now = input.now ?? new Date();
  return inTx(db, async (tx) => {
    const owned = await tx.oAuthToken.findFirst({
      select: { clientId: true },
      where: { familyId: input.familyId, userId: input.userId },
    });
    if (!owned) {
      return false;
    }
    await revokeFamilyRows(tx, input.familyId, input.reason ?? 'user_revoked', now);
    await writeAudit(tx, {
      action: 'MCP_TOKEN_REVOKED',
      clientId: owned.clientId,
      userId: input.userId,
    });
    return true;
  });
}

export type ActiveFamily = {
  familyId: string;
  clientId: string;
  scope: string;
  issuedAt: Date;
  lastUsedAt: Date | null;
};

/** Live refresh families for the Connections page: unrevoked, unexpired, newest first. */
export async function listActiveFamilies(
  db: DbOrTx,
  userId: string,
  now: Date = new Date(),
): Promise<ActiveFamily[]> {
  const rows = await db.oAuthToken.findMany({
    orderBy: { issuedAt: 'desc' },
    where: { expiresAt: { gt: now }, kind: 'REFRESH', revokedAt: null, usedAt: null, userId },
  });
  const seen = new Map<string, ActiveFamily>();
  for (const r of rows) {
    if (!seen.has(r.familyId)) {
      seen.set(r.familyId, {
        clientId: r.clientId,
        familyId: r.familyId,
        issuedAt: r.issuedAt,
        lastUsedAt: r.lastUsedAt,
        scope: r.scope,
      });
    }
  }
  return [...seen.values()];
}
