// Remembered consent (DESIGN 1.5, threat model "Client impersonation via native
// redirect", REVIEW F4).
//
// A stored consent never *skips* the screen except for https redirects. For loopback
// and private-use-scheme redirects the screen is always shown (one click) because a
// native client's identity cannot be verified through its redirect URI; the stored
// consent only pre-ticks. Step-up scopes are never stored, so never remembered.

import {
  formatScopeString,
  isStepUpScope,
  parseScopeString,
  type Scope,
} from '@ai-agents-observability/schemas';
import { type DbOrTx, inTx, type Tx, writeAudit } from './db';
import { classifyRedirect, matchRedirectUri } from './redirect';
import { revokeUserClientTokens } from './revocation';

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
): Promise<RememberedConsent | null> {
  const row = await db.oAuthConsent.findUnique({
    where: { userId_clientId: { clientId, userId } },
  });
  if (!row || row.revokedAt) {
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
  /** Skip the screen entirely (https, same client+redirect, subset of non-step-up). */
  skip: boolean;
  /** Scopes the consent screen should pre-tick (never step-up scopes). */
  prefill: Scope[];
};

/**
 * Pure rule. `skip` requires ALL of: the presented redirect is `https`; the stored
 * consent was for exactly this redirect_uri; every requested scope is non-step-up
 * and already in the stored set. Anything else shows the screen.
 */
export function evaluateRememberedConsent(input: {
  consent: RememberedConsent | null;
  redirectUri: string;
  requestedScopes: readonly Scope[];
}): ConsentDecision {
  const { consent, redirectUri, requestedScopes } = input;
  if (!consent) {
    return { prefill: [], skip: false };
  }
  // Loopback ports change per run, so pre-tick compares the registered shape.
  const sameRedirect =
    consent.redirectUri === redirectUri ||
    matchRedirectUri([consent.redirectUri], redirectUri) !== null;
  const stored = new Set<Scope>(consent.scopes);
  const prefill = sameRedirect ? requestedScopes.filter((s) => stored.has(s)) : [];
  const skip =
    classifyRedirect(redirectUri) === 'https' &&
    consent.redirectUri === redirectUri &&
    requestedScopes.length > 0 &&
    requestedScopes.every((s) => !isStepUpScope(s) && stored.has(s));
  return { prefill, skip };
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
    const existing = await getRememberedConsent(tx, input.userId, input.clientId);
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
