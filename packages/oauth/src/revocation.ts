// Token and family revocation primitives (DESIGN 1.7).

import { type DbOrTx, inTx, type Tx, writeAudit } from './db';

/** Marks a single access token revoked on its own; it does not revoke the family. */
export const ACCESS_REVOKED_REASON = 'access_revoked';

/**
 * Rows that mean "the whole family is revoked". A row revoked with NO reason still counts
 * (a future revokedAt-only writer must not silently stop killing the family): SQL's NOT IN
 * would drop NULLs, so say so explicitly.
 */
export const FAMILY_REVOKED_WHERE = {
  OR: [{ revokedReason: null }, { revokedReason: { notIn: [ACCESS_REVOKED_REASON] } }],
  revokedAt: { not: null },
};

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

/**
 * Account deactivation: revoke every token the user holds AND every stored consent,
 * so clearing `deactivatedAt` later cannot resurrect dormant families (up to 90 days
 * old) or pre-ticked consent. Call it wherever `deactivatedAt` is set.
 */
export async function revokeAllForUser(
  db: DbOrTx,
  userId: string,
  reason = 'user_deactivated',
  now: Date = new Date(),
): Promise<{ tokens: number; consents: number }> {
  return inTx(db, async (tx) => {
    // Consents FIRST: a code exchange holds its consent row (FOR NO KEY UPDATE) until it commits
    // (REVIEW-db M1), so this UPDATE waits for an in-flight mint and the token
    // statement below then sees, and revokes, what it minted.
    const consents = await tx.oAuthConsent.updateMany({
      data: { revokedAt: now },
      where: { revokedAt: null, userId },
    });
    const tokens = await revokeAllUserTokens(tx, userId, reason, now);
    return { consents: consents.count, tokens };
  });
}

/**
 * Operator kill switch for a hostile client (typically a dynamically registered one):
 * sets `disabled_at` (the token endpoint, authorize, consent and `verifyAccessToken`
 * all refuse a disabled client), revokes every token of every user and every consent.
 * Returns false for an unknown client.
 */
export async function disableClient(
  db: DbOrTx,
  clientId: string,
  now: Date = new Date(),
): Promise<boolean> {
  return inTx(db, async (tx) => {
    const res = await tx.oAuthClient.updateMany({
      data: { disabledAt: now },
      where: { disabledAt: null, id: clientId },
    });
    const exists =
      res.count === 1 || (await tx.oAuthClient.findUnique({ where: { id: clientId } }));
    if (!exists) {
      return false;
    }
    // Consents before tokens, as in revokeAllForUser (M1).
    await tx.oAuthConsent.updateMany({
      data: { revokedAt: now },
      where: { clientId, revokedAt: null },
    });
    await tx.oAuthToken.updateMany({
      data: { revokedAt: now, revokedReason: 'client_disabled' },
      where: { clientId, revokedAt: null },
    });
    return true;
  });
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
    // Wait for an in-flight refresh of this client: it holds the consent row until it
    // commits (tokens.ts `assertUserAndConsentActive`). The updates below then see the row
    // it minted; otherwise that row would stay unrevoked, count as another live family, and
    // keep the consent. Consent before tokens, the same lock order as every mint.
    await tx.$queryRaw`
      SELECT 1 FROM oauth_consents
       WHERE user_id = ${input.userId}::uuid AND client_id = ${owned.clientId}::uuid
         FOR NO KEY UPDATE`;
    await revokeFamilyRows(tx, input.familyId, input.reason ?? 'user_revoked', now);
    // The last live family of a client takes the stored consent with it, so the client
    // does not keep a pre-ticked consent the user believes they removed. Other live
    // families keep working, so the consent they depend on stays.
    const otherLive = await tx.oAuthToken.findFirst({
      select: { id: true },
      where: {
        clientId: owned.clientId,
        expiresAt: { gt: now },
        kind: 'REFRESH',
        revokedAt: null,
        usedAt: null,
        userId: input.userId,
      },
    });
    if (!otherLive) {
      await tx.oAuthConsent.updateMany({
        data: { revokedAt: now },
        where: { clientId: owned.clientId, revokedAt: null, userId: input.userId },
      });
    }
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

/**
 * Live refresh families for the Connections page: unrevoked, unexpired, newest first. A
 * family with ANY family-level revoked row is dead to `verifyAccessToken` and to refresh
 * (`isFamilyRevoked`), so it is not listed, even if one of its rows escaped the revocation.
 */
export async function listActiveFamilies(
  db: DbOrTx,
  userId: string,
  now: Date = new Date(),
): Promise<ActiveFamily[]> {
  const candidates = await db.oAuthToken.findMany({
    orderBy: { issuedAt: 'desc' },
    where: { expiresAt: { gt: now }, kind: 'REFRESH', revokedAt: null, usedAt: null, userId },
  });
  const dead = candidates.length
    ? await db.oAuthToken.findMany({
        select: { familyId: true },
        where: {
          familyId: { in: [...new Set(candidates.map((r) => r.familyId))] },
          ...FAMILY_REVOKED_WHERE,
        },
      })
    : [];
  const deadIds = new Set(dead.map((r) => r.familyId));
  const rows = candidates.filter((r) => !deadIds.has(r.familyId));
  // Refresh rows never record use; the signal is on the family's access rows.
  const used = rows.length
    ? await db.oAuthToken.findMany({
        select: { familyId: true, lastUsedAt: true },
        where: {
          familyId: { in: [...new Set(rows.map((r) => r.familyId))] },
          kind: 'ACCESS',
          lastUsedAt: { not: null },
        },
      })
    : [];
  const lastUsed = new Map<string, Date>();
  for (const u of used) {
    const prev = lastUsed.get(u.familyId);
    if (u.lastUsedAt && (!prev || u.lastUsedAt > prev)) {
      lastUsed.set(u.familyId, u.lastUsedAt);
    }
  }
  const seen = new Map<string, ActiveFamily>();
  for (const r of rows) {
    if (!seen.has(r.familyId)) {
      seen.set(r.familyId, {
        clientId: r.clientId,
        familyId: r.familyId,
        issuedAt: r.issuedAt,
        lastUsedAt: lastUsed.get(r.familyId) ?? r.lastUsedAt,
        scope: r.scope,
      });
    }
  }
  return [...seen.values()];
}
