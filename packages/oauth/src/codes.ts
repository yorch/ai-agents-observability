// Authorization codes (DESIGN 1.7): 256-bit random, stored as sha256, 60 s TTL,
// single use, PKCE S256 only, bound to client / redirect_uri / challenge / resource.

import { constantTimeEqual, randomToken, sha256Base64Url, sha256Hex } from './crypto';
import { type DbOrTx, inTx, type Tx, writeAudit } from './db';
import { OAuthError } from './errors';
import { revokeFamilyRows } from './revocation';

export const AUTH_CODE_TTL_MS = 60_000;

/** RFC 7636 section 4.1/4.2 bounds for verifier and challenge. */
const PKCE_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

export function isValidPkceString(value: unknown): value is string {
  return typeof value === 'string' && PKCE_RE.test(value);
}

/** `base64url(sha256(verifier)) == challenge`, compared in constant time. */
export async function verifyPkceS256(verifier: string, challenge: string): Promise<boolean> {
  if (!isValidPkceString(verifier) || !isValidPkceString(challenge)) {
    return false;
  }
  return constantTimeEqual(await sha256Base64Url(verifier), challenge);
}

export type IssuedCode = { code: string; familyId: string; expiresAt: Date };

/** Create a code row inside the caller's transaction. Returns the plaintext once. */
export async function issueAuthorizationCode(
  tx: Tx,
  input: {
    clientId: string;
    userId: string;
    redirectUri: string;
    codeChallenge: string;
    resource: string;
    scope: string;
    now?: Date;
  },
): Promise<IssuedCode> {
  const now = input.now ?? new Date();
  const code = randomToken(32);
  const familyId = crypto.randomUUID();
  const expiresAt = new Date(now.getTime() + AUTH_CODE_TTL_MS);
  await tx.oAuthAuthorizationCode.create({
    data: {
      clientId: input.clientId,
      codeChallenge: input.codeChallenge,
      codeHash: await sha256Hex(code),
      createdAt: now,
      expiresAt,
      familyId,
      redirectUri: input.redirectUri,
      resource: input.resource,
      scope: input.scope,
      userId: input.userId,
    },
  });
  return { code, expiresAt, familyId };
}

export type RedeemedCode = {
  userId: string;
  clientId: string;
  familyId: string;
  scope: string;
  resource: string;
  redirectUri: string;
};

export type CodeOutcome =
  | { kind: 'ok'; redeemed: RedeemedCode }
  | { kind: 'invalid'; reason: string }
  | { kind: 'reuse' };

/**
 * The redeem step against an open transaction, returning an outcome instead of throwing, so
 * a caller can mint the first token pair in the SAME transaction (a replay then finds and
 * revokes those tokens) and still commit the replay's revocation before it throws.
 */
export async function redeemCodeInTx(
  tx: Tx,
  input: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
    resource: string;
    now?: Date;
  },
): Promise<CodeOutcome> {
  if (!isValidPkceString(input.codeVerifier)) {
    return { kind: 'invalid', reason: 'code_verifier is malformed' };
  }
  if (typeof input.code !== 'string' || input.code === '' || input.code.length > 256) {
    return { kind: 'invalid', reason: 'invalid authorization code' };
  }
  const now = input.now ?? new Date();
  const codeHash = await sha256Hex(input.code);

  const row = await tx.oAuthAuthorizationCode.findUnique({ where: { codeHash } });
  if (!row) {
    return { kind: 'invalid', reason: 'invalid authorization code' };
  }
  const reuse = async (): Promise<CodeOutcome> => {
    await revokeFamilyRows(tx, row.familyId, 'code_reuse', now);
    await writeAudit(tx, {
      action: 'MCP_TOKEN_REUSE_DETECTED',
      clientId: row.clientId,
      justification: 'authorization_code_replay',
      userId: row.userId,
    });
    return { kind: 'reuse' };
  };
  if (row.consumedAt) {
    // Only the client the code was issued to can trigger the family revoke: a used
    // code that leaked (history, logs, Referer) must not be a one-shot DoS on the
    // victim's session. A mismatched replay is simply invalid.
    if (!constantTimeEqual(row.clientId, input.clientId)) {
      return { kind: 'invalid', reason: 'invalid authorization code' };
    }
    return reuse();
  }
  if (row.expiresAt.getTime() <= now.getTime()) {
    return { kind: 'invalid', reason: 'authorization code expired' };
  }
  if (
    !constantTimeEqual(row.clientId, input.clientId) ||
    !constantTimeEqual(row.redirectUri, input.redirectUri)
  ) {
    return { kind: 'invalid', reason: 'authorization code was issued to another client' };
  }
  if (!constantTimeEqual(row.resource, input.resource)) {
    return { kind: 'invalid', reason: 'resource does not match the authorization request' };
  }
  if (!(await verifyPkceS256(input.codeVerifier, row.codeChallenge))) {
    return { kind: 'invalid', reason: 'code_verifier does not match code_challenge' };
  }
  // Atomic single-use consume. Zero rows = a concurrent redemption won: replay.
  const res = await tx.oAuthAuthorizationCode.updateMany({
    data: { consumedAt: now },
    where: { codeHash, consumedAt: null, expiresAt: { gt: now } },
  });
  if (res.count !== 1) {
    return reuse();
  }
  return {
    kind: 'ok',
    redeemed: {
      clientId: row.clientId,
      familyId: row.familyId,
      redirectUri: row.redirectUri,
      resource: row.resource,
      scope: row.scope,
      userId: row.userId,
    },
  };
}

/**
 * Redeem a code at the token endpoint. Bindings (client, redirect_uri, resource,
 * PKCE verifier) are checked BEFORE the atomic consume, so a wrong guess does not
 * burn the legitimate holder's code; the consume itself is one conditional UPDATE.
 *
 * A code presented a second time (hash known, `consumed_at` set) revokes every token
 * minted from it (the family) and audits `MCP_TOKEN_REUSE_DETECTED`. The revocation
 * is committed before `invalid_grant` is thrown.
 */
export async function redeemAuthorizationCode(
  db: DbOrTx,
  input: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
    resource: string;
    now?: Date;
  },
): Promise<RedeemedCode> {
  const outcome = await inTx(db, (tx) => redeemCodeInTx(tx, input));
  return codeOutcomeOrThrow(outcome);
}

/** The redeemed code, or the `invalid_grant` its failed outcome maps to. */
export function codeOutcomeOrThrow(outcome: CodeOutcome): RedeemedCode {
  if (outcome.kind === 'ok') {
    return outcome.redeemed;
  }
  throw new OAuthError(
    'invalid_grant',
    outcome.kind === 'reuse' ? 'authorization code already used' : outcome.reason,
  );
}
