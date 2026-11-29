// Remembered consent (DESIGN 1.5, threat model "Client impersonation via native
// redirect", REVIEW F4, REVIEW-oauth MAJOR-3).
//
// A stored consent NEVER approves anything by itself: it only pre-ticks the scopes on
// the consent screen, which always needs a click (a POST carrying the single-use
// nonce). There is no silent, state-changing approval on GET. Consent also expires
// (`CONSENT_MAX_AGE_MS` from the last EXPLICIT grant) rather than renewing forever.
// Step-up scopes are never stored, so never even pre-ticked.

import { isIP } from 'node:net';
import {
  formatScopeString,
  isStepUpScope,
  parseScopeString,
  type Scope,
} from '@ai-agents-observability/schemas';
import { type DbOrTx, inTx, type Tx, writeAudit } from './db';
import { classifyRedirect, matchRedirectUri } from './redirect';
import { revokeUserClientTokens } from './revocation';

/** A stored consent is only honoured (pre-ticked) for this long after the explicit grant. */
export const CONSENT_MAX_AGE_MS = 90 * 24 * 3_600_000;

export type RememberedConsent = {
  redirectUri: string;
  scopes: Scope[];
  grantedAt: Date;
};

export function nonStepUpScopes(scopes: readonly Scope[]): Scope[] {
  return scopes.filter((s) => !isStepUpScope(s));
}

/** The user's live (unrevoked) consent for a client, or null. */
export async function getRememberedConsent(
  db: DbOrTx,
  userId: string,
  clientId: string,
  now: Date = new Date(),
): Promise<RememberedConsent | null> {
  const row = await db.oAuthConsent.findUnique({
    where: { userId_clientId: { clientId, userId } },
  });
  if (!row || row.revokedAt || now.getTime() - row.grantedAt.getTime() > CONSENT_MAX_AGE_MS) {
    return null;
  }
  return {
    grantedAt: row.grantedAt,
    redirectUri: row.redirectUri,
    // Defensive: never trust the column to be free of step-up scopes.
    scopes: nonStepUpScopes(parseScopeString(row.scope)),
  };
}

export type ConsentDecision = {
  /** Scopes the consent screen should pre-tick (never step-up scopes). */
  prefill: Scope[];
};

/** True when the redirect is an `https` URI whose host is an IP literal (not registrable). */
function isHttpsIpLiteral(uri: string): boolean {
  if (classifyRedirect(uri) !== 'https') {
    return false;
  }
  try {
    const host = new URL(uri).hostname.replace(/^\[|\]$/g, '');
    return isIP(host) !== 0;
  } catch {
    return false;
  }
}

/**
 * Pure rule. A remembered consent can only PRE-FILL the screen: the stored consent
 * must have been for the same redirect_uri (loopback ports may differ), and only
 * non-step-up scopes already in the stored set are ticked. An `https` redirect whose
 * host is an IP literal (`https://127.0.0.1/...`) is never treated as a remembered
 * https client: it is a local process, not an identifiable site.
 */
export function evaluateRememberedConsent(input: {
  consent: RememberedConsent | null;
  redirectUri: string;
  requestedScopes: readonly Scope[];
}): ConsentDecision {
  const { consent, redirectUri, requestedScopes } = input;
  if (!consent || isHttpsIpLiteral(redirectUri)) {
    return { prefill: [] };
  }
  const sameRedirect =
    consent.redirectUri === redirectUri ||
    matchRedirectUri([consent.redirectUri], redirectUri) !== null;
  const stored = new Set<Scope>(consent.scopes);
  return {
    prefill: sameRedirect ? requestedScopes.filter((s) => !isStepUpScope(s) && stored.has(s)) : [],
  };
}

/**
 * Persist consent for `(user, client)`. Only non-step-up scopes are stored. If the
 * previous live consent was for the same redirect_uri, the stored set widens
 * (union); a different redirect_uri replaces it, so memory never crosses redirects.
 */
export async function recordConsent(
  db: DbOrTx,
  input: {
    userId: string;
    clientId: string;
    redirectUri: string;
    grantedScopes: readonly Scope[];
    now?: Date;
  },
): Promise<void> {
  const now = input.now ?? new Date();
  await inTx(db, async (tx: Tx) => {
    // Serialise concurrent consents for the same (user, client): without the row lock
    // both read the same stored scopes and the second upsert drops the first's union.
    await tx.$queryRaw`
      SELECT 1 FROM oauth_consents
       WHERE user_id = ${input.userId}::uuid AND client_id = ${input.clientId}::uuid
         FOR UPDATE`;
    const existing = await getRememberedConsent(tx, input.userId, input.clientId, now);
    const keep =
      existing && existing.redirectUri === input.redirectUri ? existing.scopes : ([] as Scope[]);
    const scope = formatScopeString([...keep, ...nonStepUpScopes(input.grantedScopes)]);
    await tx.oAuthConsent.upsert({
      create: {
        clientId: input.clientId,
        grantedAt: now,
        redirectUri: input.redirectUri,
        scope,
        userId: input.userId,
      },
      update: { grantedAt: now, redirectUri: input.redirectUri, revokedAt: null, scope },
      where: { userId_clientId: { clientId: input.clientId, userId: input.userId } },
    });
  });
}

/**
 * Revoke a user's consent for a client and every token family derived from it.
 * Takes effect on the next request (the verify query reads revoked_at).
 */
export async function revokeConsent(
  db: DbOrTx,
  input: { userId: string; clientId: string; now?: Date },
): Promise<void> {
  const now = input.now ?? new Date();
  await inTx(db, async (tx) => {
    await tx.oAuthConsent.updateMany({
      data: { revokedAt: now },
      where: { clientId: input.clientId, revokedAt: null, userId: input.userId },
    });
    await revokeUserClientTokens(tx, input.userId, input.clientId, 'consent_revoked', now);
    await writeAudit(tx, {
      action: 'MCP_TOKEN_REVOKED',
      clientId: input.clientId,
      justification: 'consent_revoked',
      userId: input.userId,
    });
  });
}
