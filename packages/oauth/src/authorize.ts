// Authorization requests and consent decisions (DESIGN 1.4 and 1.5).
//
// `startAuthorization` is what `GET /oauth/authorize` (apps/mcp) calls; the
// `approve*` / `deny*` functions are what the web consent decision route calls.

import {
  DEFAULT_SCOPE,
  formatScopeString,
  parseScopeString,
  type Scope,
} from '@ai-agents-observability/schemas';
import { getEnabledClient } from './clients';
import { issueAuthorizationCode, isValidPkceString } from './codes';
import { evaluateRememberedConsent, getRememberedConsent, recordConsent } from './consent';
import { constantTimeEqual, randomToken } from './crypto';
import { type DbOrTx, inTx, type Tx, writeAudit } from './db';
import { OAuthError } from './errors';
import { buildRedirectUrl, matchRedirectUri } from './redirect';

export const AUTH_REQUEST_TTL_MS = 10 * 60_000;
const MAX_STATE = 512;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{43}$/;

export type AuthorizeParams = Record<string, string | string[] | undefined>;

export type AuthorizeConfig = {
  /** Canonical resource, e.g. `${MCP_PUBLIC_URL}/mcp`. */
  resource: string;
  /** Issuer identifier returned as `iss` (RFC 9207). */
  issuer: string;
  now?: Date;
};

export type AuthorizeResult =
  /** client_id / redirect_uri untrusted: render an error page on mcp, NEVER redirect. */
  | { kind: 'error_page'; error: 'invalid_request' | 'invalid_client'; description: string }
  /** redirect_uri is trusted: send the error back to it. */
  | {
      kind: 'redirect_error';
      redirectUrl: string;
      error: string;
      description: string;
    }
  | {
      kind: 'ok';
      requestId: string;
      consentNonce: string;
      expiresAt: Date;
      clientId: string;
      redirectUri: string;
      scopes: Scope[];
    };

function single(params: AuthorizeParams, key: string): string | undefined | 'MULTIPLE' {
  const v = params[key];
  if (Array.isArray(v)) {
    return v.length === 1 ? v[0] : 'MULTIPLE';
  }
  return v;
}

/**
 * Validate an authorization request in the order DESIGN 1.4 prescribes and, if it
 * is acceptable, persist the pending request row. Never redirects before the
 * client and redirect_uri are trusted.
 */
export async function startAuthorization(
  db: DbOrTx,
  params: AuthorizeParams,
  cfg: AuthorizeConfig,
): Promise<AuthorizeResult> {
  const now = cfg.now ?? new Date();

  // 1. client_id and redirect_uri.
  const clientIdRaw = single(params, 'client_id');
  const redirectRaw = single(params, 'redirect_uri');
  if (clientIdRaw === 'MULTIPLE' || redirectRaw === 'MULTIPLE') {
    return { description: 'duplicate parameter', error: 'invalid_request', kind: 'error_page' };
  }
  const client = await getEnabledClient(db, clientIdRaw);
  if (!client) {
    return { description: 'unknown client', error: 'invalid_client', kind: 'error_page' };
  }
  if (!redirectRaw || matchRedirectUri(client.redirectUris, redirectRaw) === null) {
    return {
      description: 'redirect_uri is not registered for this client',
      error: 'invalid_request',
      kind: 'error_page',
    };
  }
  const redirectUri: string = redirectRaw;

  // 2. From here on, errors go back to the (now trusted) redirect_uri.
  const stateRaw = single(params, 'state');
  const state =
    typeof stateRaw === 'string' && stateRaw.length > 0 && stateRaw.length <= MAX_STATE
      ? stateRaw
      : undefined;
  const fail = (error: string, description: string): AuthorizeResult => ({
    description,
    error,
    kind: 'redirect_error',
    redirectUrl: buildRedirectUrl(redirectUri, {
      error,
      error_description: description,
      iss: cfg.issuer,
      state,
    }),
  });

  if (stateRaw === 'MULTIPLE' || (typeof stateRaw === 'string' && stateRaw.length > MAX_STATE)) {
    return fail('invalid_request', 'state is invalid');
  }
  const responseType = single(params, 'response_type');
  if (responseType !== 'code') {
    return fail('unsupported_response_type', 'response_type must be "code"');
  }

  // 3. PKCE, S256 only.
  const challenge = single(params, 'code_challenge');
  const method = single(params, 'code_challenge_method');
  if (challenge === 'MULTIPLE' || !isValidPkceString(challenge)) {
    return fail('invalid_request', 'code_challenge is missing or malformed');
  }
  if (method !== 'S256') {
    return fail('invalid_request', 'code_challenge_method must be S256');
  }

  // 5. Audience binding (RFC 8707): exactly one, exactly the canonical resource.
  const resource = single(params, 'resource');
  if (resource === 'MULTIPLE') {
    return fail('invalid_target', 'multiple resource values are not accepted');
  }
  if (resource !== cfg.resource) {
    return fail('invalid_target', 'resource must be the canonical MCP resource');
  }

  // 6. Scope: unknown scopes dropped; empty -> default; capped by the registered ceiling.
  const scopeRaw = single(params, 'scope');
  if (scopeRaw === 'MULTIPLE') {
    return fail('invalid_request', 'duplicate scope parameter');
  }
  let scopes = parseScopeString(scopeRaw);
  if (scopes.length === 0) {
    scopes = [DEFAULT_SCOPE];
  }
  if (client.scope) {
    const ceiling = new Set(parseScopeString(client.scope));
    scopes = scopes.filter((s) => ceiling.has(s));
    if (scopes.length === 0) {
      return fail('invalid_scope', 'none of the requested scopes is allowed for this client');
    }
  }

  // 7. Persist the pending request.
  const requestId = randomToken(32);
  const consentNonce = randomToken(32);
  const expiresAt = new Date(now.getTime() + AUTH_REQUEST_TTL_MS);
  await db.oAuthAuthorizationRequest.create({
    data: {
      clientId: client.id,
      codeChallenge: challenge,
      consentNonce,
      createdAt: now,
      expiresAt,
      id: requestId,
      redirectUri,
      resource,
      scope: formatScopeString(scopes),
      state: state ?? null,
    },
  });
  return {
    clientId: client.id,
    consentNonce,
    expiresAt,
    kind: 'ok',
    redirectUri,
    requestId,
    scopes,
  };
}

export type PendingRequest = {
  id: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  scopes: Scope[];
  state: string | null;
  resource: string;
  expiresAt: Date;
  /** The nonce the consent form must echo; render it into a hidden field. */
  consentNonce: string;
};

/** The pending request for the consent page, or null (missing, expired, completed, client gone). */
export async function getPendingRequest(
  db: DbOrTx,
  id: unknown,
  now: Date = new Date(),
): Promise<PendingRequest | null> {
  if (typeof id !== 'string' || !REQUEST_ID_RE.test(id)) {
    return null;
  }
  const row = await db.oAuthAuthorizationRequest.findUnique({
    include: { client: true },
    where: { id },
  });
  if (
    !row ||
    row.completedAt ||
    row.expiresAt.getTime() <= now.getTime() ||
    row.client.disabledAt
  ) {
    return null;
  }
  return {
    clientId: row.clientId,
    clientName: row.client.clientName,
    consentNonce: row.consentNonce,
    expiresAt: row.expiresAt,
    id: row.id,
    redirectUri: row.redirectUri,
    resource: row.resource,
    scopes: parseScopeString(row.scope),
    state: row.state,
  };
}

export type ConsentOutcome = {
  /** Where to 303 the browser: `redirect_uri?code=...&state=...&iss=...`. */
  redirectUrl: string;
  /** The plaintext code, for tests and logging-free callers; never persist it. */
  code: string;
};

async function claimRequest(tx: Tx, id: string, now: Date): Promise<void> {
  const res = await tx.oAuthAuthorizationRequest.updateMany({
    data: { completedAt: now },
    where: { completedAt: null, expiresAt: { gt: now }, id },
  });
  if (res.count !== 1) {
    throw new OAuthError('invalid_request', 'authorization request expired or already completed');
  }
}

async function loadRequestForDecision(tx: Tx, requestId: string, now: Date) {
  if (!REQUEST_ID_RE.test(requestId)) {
    throw new OAuthError('invalid_request', 'unknown authorization request');
  }
  const req = await tx.oAuthAuthorizationRequest.findUnique({
    include: { client: true },
    where: { id: requestId },
  });
  if (!req || req.completedAt || req.expiresAt.getTime() <= now.getTime()) {
    throw new OAuthError('invalid_request', 'authorization request expired or already completed');
  }
  if (req.client.disabledAt) {
    throw new OAuthError('access_denied', 'client is disabled');
  }
  return req;
}

async function completeApproval(
  tx: Tx,
  req: NonNullable<Awaited<ReturnType<typeof loadRequestForDecision>>>,
  input: { userId: string; grantedScopes: readonly Scope[]; issuer: string; now: Date },
): Promise<ConsentOutcome> {
  const requested = new Set(parseScopeString(req.scope));
  const granted = parseScopeString(formatScopeString(input.grantedScopes));
  if (granted.length === 0 || granted.some((s) => !requested.has(s))) {
    throw new OAuthError(
      'invalid_scope',
      'granted scopes must be a non-empty subset of the request',
    );
  }
  const user = await tx.user.findUnique({
    select: { deactivatedAt: true, id: true },
    where: { id: input.userId },
  });
  if (!user || user.deactivatedAt) {
    throw new OAuthError('access_denied', 'user is not active');
  }

  await claimRequest(tx, req.id, input.now);
  const scope = formatScopeString(granted);
  await recordConsent(tx, {
    clientId: req.clientId,
    grantedScopes: granted,
    now: input.now,
    redirectUri: req.redirectUri,
    userId: input.userId,
  });
  const issued = await issueAuthorizationCode(tx, {
    clientId: req.clientId,
    codeChallenge: req.codeChallenge,
    now: input.now,
    redirectUri: req.redirectUri,
    resource: req.resource,
    scope,
    userId: input.userId,
  });
  await writeAudit(tx, {
    action: 'MCP_CONSENT_GRANTED',
    clientId: req.clientId,
    justification: scope,
    userId: input.userId,
  });
  return {
    code: issued.code,
    redirectUrl: buildRedirectUrl(req.redirectUri, {
      code: issued.code,
      iss: input.issuer,
      state: req.state ?? undefined,
    }),
  };
}

/**
 * Approve from the consent form. Requires the single-use `consent_nonce` stored on
 * the request (constant-time compare): the request id alone is not enough. The
 * caller has already authenticated `userId` via the web session, verified Origin,
 * and re-run the role filter on `grantedScopes`.
 */
export async function approveAuthorizationRequest(
  db: DbOrTx,
  input: {
    requestId: string;
    consentNonce: string;
    userId: string;
    grantedScopes: readonly Scope[];
    issuer: string;
    now?: Date;
  },
): Promise<ConsentOutcome> {
  const now = input.now ?? new Date();
  return inTx(db, async (tx) => {
    const req = await loadRequestForDecision(tx, input.requestId, now);
    if (!constantTimeEqual(req.consentNonce, input.consentNonce)) {
      throw new OAuthError('invalid_request', 'consent nonce mismatch');
    }
    return completeApproval(tx, req, { ...input, now });
  });
}

/**
 * Silent re-consent: allowed only when the remembered-consent rule says skip
 * (https redirect, same client+redirect, subset of stored non-step-up scopes). The
 * server re-checks the rule here; callers cannot force it.
 */
export async function approveRememberedAuthorization(
  db: DbOrTx,
  input: { requestId: string; userId: string; issuer: string; now?: Date },
): Promise<ConsentOutcome> {
  const now = input.now ?? new Date();
  return inTx(db, async (tx) => {
    const req = await loadRequestForDecision(tx, input.requestId, now);
    const requested = parseScopeString(req.scope);
    const decision = evaluateRememberedConsent({
      consent: await getRememberedConsent(tx, input.userId, req.clientId),
      redirectUri: req.redirectUri,
      requestedScopes: requested,
    });
    if (!decision.skip) {
      throw new OAuthError('access_denied', 'explicit consent is required');
    }
    return completeApproval(tx, req, { ...input, grantedScopes: requested, now });
  });
}

/** Deny: marks the request completed and returns the `access_denied` redirect. */
export async function denyAuthorizationRequest(
  db: DbOrTx,
  input: { requestId: string; consentNonce: string; issuer: string; now?: Date },
): Promise<{ redirectUrl: string }> {
  const now = input.now ?? new Date();
  return inTx(db, async (tx) => {
    const req = await loadRequestForDecision(tx, input.requestId, now);
    if (!constantTimeEqual(req.consentNonce, input.consentNonce)) {
      throw new OAuthError('invalid_request', 'consent nonce mismatch');
    }
    await claimRequest(tx, req.id, now);
    return {
      redirectUrl: buildRedirectUrl(req.redirectUri, {
        error: 'access_denied',
        iss: input.issuer,
        state: req.state ?? undefined,
      }),
    };
  });
}
