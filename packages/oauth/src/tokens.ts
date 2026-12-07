// Token issuance, STRICT refresh rotation with reuse detection (no grace window, no
// siblings), access-token verification, and revocation (DESIGN 1.7).

import {
  type McpKeyPair,
  type McpPublicKey,
  signMcpAccessToken,
  verifyMcpAccessJwt,
} from '@ai-agents-observability/auth/server';
import {
  formatScopeString,
  parseScopeString,
  refreshAbsoluteSeconds,
  type Scope,
  TOKEN_LIFETIMES,
} from '@ai-agents-observability/schemas';
import { getEnabledClient } from './clients';
import { type CodeOutcome, codeOutcomeOrThrow, redeemCodeInTx } from './codes';
import { constantTimeEqual, randomToken, sha256Hex } from './crypto';
import { type DbOrTx, inTx, type Tx, writeAudit } from './db';
import { OAuthError } from './errors';
import { revokeFamilyRows } from './revocation';

export const REFRESH_TOKEN_PREFIX = 'mcr_';
/** `revokedReason` for a single revoked access token (does NOT revoke the family). */
export const ACCESS_REVOKED_REASON = 'access_revoked';
/** Live refresh families one user may hold for one client; the oldest are revoked beyond it. */
export const MAX_LIVE_FAMILIES_PER_USER_CLIENT = 10;
/** `revokedReason` for a family evicted by `MAX_LIVE_FAMILIES_PER_USER_CLIENT`. */
export const FAMILY_CAP_REVOKED_REASON = 'family_cap';

export type TokenDeps = {
  keyPair: McpKeyPair;
  issuer: string;
  /** Canonical resource: `aud` of every access token. */
  resource: string;
  /** When true the absolute refresh-family cap drops to 30 days (F14). */
  githubAllowedOrgSet: boolean;
  /** Test clock. */
  now?: Date;
};

export type TokenResponse = {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  /** Omitted when the client never registered the `refresh_token` grant. */
  refresh_token?: string;
  scope: string;
};

type RefreshOutcome =
  | { kind: 'ok'; response: TokenResponse }
  | { kind: 'fail'; description: string }
  | { kind: 'reuse' };

const SLIDING_MS = TOKEN_LIFETIMES.refreshSlidingSeconds * 1000;

/** True if any family row was revoked at family level (not just one access token). */
export async function isFamilyRevoked(tx: DbOrTx, familyId: string): Promise<boolean> {
  const hit = await tx.oAuthToken.findFirst({
    select: { id: true },
    where: {
      familyId,
      // A row revoked with NO reason still counts as a family revocation (a future
      // revokedAt-only writer must not silently stop killing the family): SQL's
      // NOT IN would drop NULLs, so say so explicitly.
      OR: [{ revokedReason: null }, { revokedReason: { notIn: [ACCESS_REVOKED_REASON] } }],
      revokedAt: { not: null },
    },
  });
  return hit !== null;
}

async function mintPair(
  tx: Tx,
  deps: TokenDeps,
  input: {
    userId: string;
    clientId: string;
    familyId: string;
    scope: string;
    parentId: string | null;
    /** Absolute end of the family; stored on every row (`absolute_expires_at`). */
    deadline: Date;
    now: Date;
    /** False when the client did not register the refresh_token grant. */
    exposeRefresh: boolean;
  },
): Promise<TokenResponse> {
  const { now } = input;
  const refreshExpires = new Date(Math.min(now.getTime() + SLIDING_MS, input.deadline.getTime()));
  const remainingS = Math.floor((input.deadline.getTime() - now.getTime()) / 1000);
  const ttl = Math.max(1, Math.min(TOKEN_LIFETIMES.accessTtlSeconds, remainingS));

  const refreshToken = `${REFRESH_TOKEN_PREFIX}${randomToken(32)}`;
  const refreshId = crypto.randomUUID();
  const jti = crypto.randomUUID();
  const nowS = Math.floor(now.getTime() / 1000);
  const signed = await signMcpAccessToken(deps.keyPair, {
    aud: deps.resource,
    client_id: input.clientId,
    fam: input.familyId,
    iss: deps.issuer,
    jti,
    now: nowS,
    scope: input.scope,
    sub: input.userId,
    ttlSeconds: ttl,
  });

  await tx.oAuthToken.create({
    data: {
      absoluteExpiresAt: input.deadline,
      audience: deps.resource,
      clientId: input.clientId,
      expiresAt: refreshExpires,
      familyId: input.familyId,
      id: refreshId,
      issuedAt: now,
      kind: 'REFRESH',
      parentId: input.parentId,
      scope: input.scope,
      tokenHash: await sha256Hex(refreshToken),
      userId: input.userId,
    },
  });
  // The access row's parent is the refresh token it was issued WITH.
  await tx.oAuthToken.create({
    data: {
      absoluteExpiresAt: input.deadline,
      audience: deps.resource,
      clientId: input.clientId,
      expiresAt: new Date(signed.expiresAt * 1000),
      familyId: input.familyId,
      id: jti,
      issuedAt: now,
      kind: 'ACCESS',
      parentId: refreshId,
      scope: input.scope,
      userId: input.userId,
    },
  });
  // Throttled (REVIEW-db m3): an unconditional UPDATE here makes every mint for one
  // client serialise on its row lock until commit. `lastUsedAt` also gates idle-client
  // GC, which needs only day-level precision, so touch it at most every 5 minutes.
  await tx.oAuthClient.updateMany({
    data: { lastUsedAt: now },
    where: {
      id: input.clientId,
      OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: new Date(now.getTime() - 5 * 60_000) } }],
    },
  });

  return {
    access_token: signed.token,
    expires_in: ttl,
    ...(input.exposeRefresh ? { refresh_token: refreshToken } : {}),
    scope: input.scope,
    token_type: 'Bearer',
  };
}

async function assertUserAndConsentActive(
  tx: Tx,
  userId: string,
  clientId: string,
): Promise<string | null> {
  const user = await tx.user.findUnique({
    select: { deactivatedAt: true },
    where: { id: userId },
  });
  if (!user || user.deactivatedAt) {
    return 'user is not active';
  }
  // M1: take the consent row FOR NO KEY UPDATE (it was FOR SHARE; the stronger lock also
  // serialises concurrent mints for one (user, client), which the family cap below needs
  // so that two racing exchanges cannot both count N families and both mint) BEFORE reading it and keep it until this
  // transaction commits. A concurrent `revokeConsent` (UPDATE oauth_consents) then
  // either committed first (the read below sees it) or waits for this mint to commit,
  // after which its token revocation statement sees, and kills, the tokens minted here.
  await tx.$queryRaw`
    SELECT 1 FROM oauth_consents
     WHERE user_id = ${userId}::uuid AND client_id = ${clientId}::uuid
       FOR NO KEY UPDATE`;
  const consent = await tx.oAuthConsent.findUnique({
    select: { revokedAt: true },
    where: { userId_clientId: { clientId, userId } },
  });
  if (!consent || consent.revokedAt) {
    return 'consent has been revoked';
  }
  return null;
}

/**
 * Keep a (user, client) pair at or below `MAX_LIVE_FAMILIES_PER_USER_CLIENT` live
 * families INCLUDING the one about to be minted: revoke the least recently rotated
 * families first, each with an `MCP_TOKEN_REVOKED` audit row. Runs inside the mint
 * transaction while the consent row lock from `assertUserAndConsentActive` is held, so
 * concurrent mints for the pair are serialised and cannot overshoot.
 */
async function enforceFamilyCap(tx: Tx, userId: string, clientId: string, now: Date) {
  const live = await tx.oAuthToken.findMany({
    orderBy: [{ issuedAt: 'asc' }, { id: 'asc' }],
    select: { familyId: true },
    where: {
      clientId,
      expiresAt: { gt: now },
      kind: 'REFRESH',
      revokedAt: null,
      usedAt: null,
      userId,
    },
  });
  const families = [...new Set(live.map((r) => r.familyId))];
  const excess = families.length - (MAX_LIVE_FAMILIES_PER_USER_CLIENT - 1);
  for (const familyId of families.slice(0, Math.max(0, excess))) {
    await revokeFamilyRows(tx, familyId, FAMILY_CAP_REVOKED_REASON, now);
    await writeAudit(tx, {
      action: 'MCP_TOKEN_REVOKED',
      clientId,
      justification: FAMILY_CAP_REVOKED_REASON,
      userId,
    });
  }
}

/** `authorization_code` grant: redeem, then mint the first access + refresh pair. */
export async function exchangeAuthorizationCode(
  db: DbOrTx,
  deps: TokenDeps,
  input: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
    /** Optional at the token endpoint; when present must be the canonical resource. */
    resource?: string | undefined;
  },
): Promise<TokenResponse> {
  const now = deps.now ?? new Date();
  if (input.resource !== undefined && input.resource !== deps.resource) {
    throw new OAuthError('invalid_target', 'resource must be the canonical MCP resource');
  }
  const client = await getEnabledClient(db, input.clientId);
  if (!client) {
    throw new OAuthError('invalid_client', 'unknown client');
  }
  if (!client.grantTypes.includes('authorization_code')) {
    throw new OAuthError('unauthorized_client', 'client may not use authorization_code');
  }

  // Redeem and mint in ONE transaction. With two transactions a racing replay could commit
  // its family revocation before the winner inserted its rows, leaving the winner's tokens
  // live although MCP_TOKEN_REUSE_DETECTED was audited. The loser's atomic consume blocks on
  // the winner's row lock until the winner commits (code + tokens together), so the loser's
  // revoke always sees, and kills, the minted family.
  const outcome = await inTx(
    db,
    async (tx): Promise<{ kind: 'minted'; token: TokenResponse } | CodeOutcome> => {
      const res = await redeemCodeInTx(tx, {
        clientId: client.id,
        code: input.code,
        codeVerifier: input.codeVerifier,
        now,
        redirectUri: input.redirectUri,
        resource: deps.resource,
      });
      if (res.kind !== 'ok') {
        return res; // a replay's revocation + audit commit with this transaction
      }
      const redeemed = res.redeemed;
      const problem = await assertUserAndConsentActive(tx, redeemed.userId, redeemed.clientId);
      if (problem) {
        // The code stays consumed (as before); nothing is minted.
        return { kind: 'invalid', reason: problem };
      }
      await enforceFamilyCap(tx, redeemed.userId, redeemed.clientId, now);
      const scopes = parseScopeString(redeemed.scope);
      const deadline = new Date(
        now.getTime() +
          refreshAbsoluteSeconds(scopes, { githubAllowedOrgSet: deps.githubAllowedOrgSet }) * 1000,
      );
      const token = await mintPair(tx, deps, {
        clientId: redeemed.clientId,
        deadline,
        exposeRefresh: client.grantTypes.includes('refresh_token'),
        familyId: redeemed.familyId,
        now,
        parentId: null,
        scope: formatScopeString(scopes),
        userId: redeemed.userId,
      });
      return { kind: 'minted', token };
    },
  );
  if (outcome.kind === 'minted') {
    return outcome.token;
  }
  // 'ok' cannot reach here (it is turned into 'minted' or an invalid outcome above).
  codeOutcomeOrThrow(outcome);
  throw new OAuthError('server_error', 'authorization code redemption did not complete');
}

/**
 * `refresh_token` grant. Rotation: the presented token is consumed by one
 * conditional UPDATE and replaced by a new access + refresh pair in the same family.
 * May downscope (`scope` subset of the parent's), never widen.
 *
 * STRICT rotation: presenting an already-rotated (used) token again, at ANY time and
 * from any client that knows it, is reuse. It revokes the WHOLE family, audits the
 * alert-grade `MCP_TOKEN_REUSE_DETECTED` and answers `invalid_grant`; the revocation
 * is committed before the error is thrown. There is no grace window and no sibling
 * issuance: a client that retries a refresh whose response it lost (network error)
 * with the SAME token has therefore revoked its own family and must re-authorize. A
 * client must persist the new refresh token before it uses it.
 */
export async function refreshTokens(
  db: DbOrTx,
  deps: TokenDeps,
  input: {
    refreshToken: string;
    clientId: string;
    scope?: string | undefined;
    resource?: string | undefined;
  },
): Promise<TokenResponse> {
  const now = deps.now ?? new Date();
  if (input.resource !== undefined && input.resource !== deps.resource) {
    throw new OAuthError('invalid_target', 'resource must be the canonical MCP resource');
  }
  const client = await getEnabledClient(db, input.clientId);
  if (!client) {
    throw new OAuthError('invalid_client', 'unknown client');
  }
  if (!client.grantTypes.includes('refresh_token')) {
    throw new OAuthError('unauthorized_client', 'client may not use refresh_token');
  }
  const presented = input.refreshToken;
  if (
    typeof presented !== 'string' ||
    !presented.startsWith(REFRESH_TOKEN_PREFIX) ||
    presented.length > 256
  ) {
    throw new OAuthError('invalid_grant', 'invalid refresh token');
  }
  const tokenHash = await sha256Hex(presented);

  const outcome = await inTx(db, async (tx): Promise<RefreshOutcome> => {
    const fail = (description: string): RefreshOutcome => ({ description, kind: 'fail' });
    const row = await tx.oAuthToken.findUnique({ where: { tokenHash } });
    if (row?.kind !== 'REFRESH') {
      return fail('invalid refresh token');
    }
    if (!constantTimeEqual(row.clientId, client.id)) {
      return fail('refresh token was issued to another client');
    }
    const reuse = async (why: string): Promise<RefreshOutcome> => {
      await revokeFamilyRows(tx, row.familyId, 'refresh_reuse', now);
      await writeAudit(tx, {
        action: 'MCP_TOKEN_REUSE_DETECTED',
        clientId: row.clientId,
        justification: why,
        userId: row.userId,
      });
      return { kind: 'reuse' };
    };
    if (row.revokedAt) {
      // Already revoked (a family revoke, a user revoke, or an earlier reuse): nothing
      // more to kill and no new alert.
      return fail('refresh token is revoked or expired');
    }
    if (row.usedAt) {
      // Strict rotation: a rotated token presented again is reuse, whenever it happens
      // (even after the token itself expired; a leaked old token is still a leak).
      return reuse('rotated_token_presented');
    }
    if (row.expiresAt.getTime() <= now.getTime()) {
      return fail('refresh token is revoked or expired');
    }
    if (await isFamilyRevoked(tx, row.familyId)) {
      return fail('refresh token is revoked or expired');
    }
    const problem = await assertUserAndConsentActive(tx, row.userId, row.clientId);
    if (problem) {
      return fail(problem);
    }

    const parentScopes = parseScopeString(row.scope);
    let scopes: Scope[] = parentScopes;
    if (input.scope !== undefined && input.scope.trim() !== '') {
      const requested = input.scope.split(/\s+/).filter(Boolean);
      const parentSet = new Set<string>(parentScopes);
      if (requested.some((s) => !parentSet.has(s))) {
        throw new OAuthError('invalid_scope', 'refresh may not widen the granted scope');
      }
      scopes = parseScopeString(requested.join(' '));
      if (scopes.length === 0) {
        throw new OAuthError('invalid_scope', 'no valid scope requested');
      }
    }

    // The absolute family end was fixed at the family's first mint and is copied onto
    // every row, so a tier-2 family cannot shed its 8 h cap by downscoping and
    // refreshing again, and no old row has to outlive its expiry to anchor it.
    const deadline = row.absoluteExpiresAt;
    if (deadline.getTime() <= now.getTime()) {
      return fail('refresh token family has reached its absolute lifetime');
    }
    // Atomic single-use consume. Of two concurrent presentations of the same token the
    // loser blocks on the winner's row lock, sees `used_at` set, matches zero rows and
    // is treated as reuse below (strict rotation: a double submit revokes the family).
    const consumed = await tx.oAuthToken.updateMany({
      data: { usedAt: now },
      where: { expiresAt: { gt: now }, id: row.id, revokedAt: null, usedAt: null },
    });
    if (consumed.count !== 1) {
      const fresh = await tx.oAuthToken.findUnique({ where: { id: row.id } });
      if (!fresh || fresh.revokedAt) {
        return fail('refresh token is revoked or expired');
      }
      return fresh.usedAt ? reuse('rotated_token_presented') : fail('refresh token is expired');
    }
    return {
      kind: 'ok',
      response: await mintPair(tx, deps, {
        clientId: row.clientId,
        deadline,
        exposeRefresh: true,
        familyId: row.familyId,
        now,
        parentId: row.id,
        scope: formatScopeString(scopes),
        userId: row.userId,
      }),
    };
  });

  if (outcome.kind === 'ok') {
    return outcome.response;
  }
  throw new OAuthError(
    'invalid_grant',
    outcome.kind === 'reuse' ? 'refresh token reuse detected' : outcome.description,
  );
}

export type VerifiedAccess = {
  userId: string;
  clientId: string;
  jti: string;
  familyId: string;
  scopes: Scope[];
  orgRole: string;
  exp: number;
};

/**
 * Signature/claim verification (auth package) followed by the revocation and user
 * lookup of design 1.7: the access row exists and is unrevoked, its family is not
 * revoked, the user is active. No caching: revocation, deactivation and a role
 * change take effect on the next call. Throws on any failure.
 */
export async function verifyAccessToken(
  db: DbOrTx,
  token: string,
  opts: { keys: readonly McpPublicKey[]; issuer: string; audience: string; now?: Date },
): Promise<VerifiedAccess> {
  const now = opts.now ?? new Date();
  const payload = await verifyMcpAccessJwt(token, {
    audience: opts.audience,
    issuer: opts.issuer,
    keys: opts.keys,
    now: Math.floor(now.getTime() / 1000),
  });
  const row = await db.oAuthToken.findUnique({
    include: {
      client: { select: { disabledAt: true } },
      user: { select: { deactivatedAt: true, orgRole: true } },
    },
    where: { id: payload.jti },
  });
  if (
    row?.kind !== 'ACCESS' ||
    row.revokedAt ||
    row.userId !== payload.userId ||
    row.clientId !== payload.clientId ||
    row.familyId !== payload.familyId ||
    row.user.deactivatedAt ||
    // The FK guarantees the client row; tolerate its absence in lightweight test doubles.
    row.client?.disabledAt
  ) {
    throw new Error('Token is revoked or unknown');
  }
  if (await isFamilyRevoked(db, row.familyId)) {
    throw new Error('Token is revoked or unknown');
  }
  return {
    clientId: row.clientId,
    exp: payload.exp,
    familyId: row.familyId,
    jti: row.id,
    orgRole: row.user.orgRole,
    scopes: parseScopeString(payload.scope),
    userId: row.userId,
  };
}

/**
 * RFC 7009 revocation, authenticated by possession plus a matching `client_id`.
 * Never reveals anything: resolves quietly whether or not anything changed. A
 * refresh token revokes its whole family; an access token revokes its `jti` only.
 * A token whose client does not match is ignored.
 */
export async function revokeToken(
  db: DbOrTx,
  input: {
    token: string;
    clientId: string;
    tokenTypeHint?: string | undefined;
    keys: readonly McpPublicKey[];
    issuer: string;
    audience: string;
    now?: Date;
  },
): Promise<void> {
  const now = input.now ?? new Date();
  const token = input.token;
  if (typeof token !== 'string' || token === '' || token.length > 4096) {
    return;
  }
  const tryRefresh = async (): Promise<boolean> => {
    if (!token.startsWith(REFRESH_TOKEN_PREFIX)) {
      return false;
    }
    const tokenHash = await sha256Hex(token);
    await inTx(db, async (tx) => {
      const row = await tx.oAuthToken.findUnique({ where: { tokenHash } });
      if (row?.kind !== 'REFRESH' || !constantTimeEqual(row.clientId, input.clientId)) {
        return;
      }
      await revokeFamilyRows(tx, row.familyId, 'revoked', now);
      await writeAudit(tx, {
        action: 'MCP_TOKEN_REVOKED',
        clientId: row.clientId,
        userId: row.userId,
      });
    });
    return true;
  };
  const tryAccess = async (): Promise<boolean> => {
    if (token.startsWith(REFRESH_TOKEN_PREFIX)) {
      return false;
    }
    let jti: string;
    try {
      const payload = await verifyMcpAccessJwt(token, {
        audience: input.audience,
        issuer: input.issuer,
        keys: input.keys,
        now: Math.floor(now.getTime() / 1000),
      });
      if (!constantTimeEqual(payload.clientId, input.clientId)) {
        return true;
      }
      jti = payload.jti;
    } catch {
      return false;
    }
    await inTx(db, async (tx) => {
      const res = await tx.oAuthToken.updateMany({
        data: { revokedAt: now, revokedReason: ACCESS_REVOKED_REASON },
        where: { clientId: input.clientId, id: jti, kind: 'ACCESS', revokedAt: null },
      });
      if (res.count === 1) {
        const row = await tx.oAuthToken.findUnique({
          select: { userId: true },
          where: { id: jti },
        });
        if (row) {
          await writeAudit(tx, {
            action: 'MCP_TOKEN_REVOKED',
            clientId: input.clientId,
            tokenJti: jti,
            userId: row.userId,
          });
        }
      }
    });
    return true;
  };

  // `token_type_hint` only chooses which lookup runs first (RFC 7009 section 2.1).
  const order =
    input.tokenTypeHint === 'access_token' ? [tryAccess, tryRefresh] : [tryRefresh, tryAccess];
  for (const attempt of order) {
    if (await attempt()) {
      return;
    }
  }
}
