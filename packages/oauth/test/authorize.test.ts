import { describe, expect, it } from 'vitest';
import {
  approveAuthorizationRequest,
  denyAuthorizationRequest,
  getPendingRequest,
  startAuthorization,
} from '../src/authorize';
import {
  CONSENT_MAX_AGE_MS,
  evaluateRememberedConsent,
  getRememberedConsent,
  recordConsent,
  revokeConsent,
} from '../src/consent';
import { OAuthError } from '../src/errors';
import { revokeFamily } from '../src/revocation';
import {
  CLIENT_REDIRECT,
  challengeFor,
  ISSUER,
  issueFirstTokens,
  makeWorld,
  RESOURCE,
  USER_ID,
  type World,
} from './helpers';

async function params(w: World, over: Record<string, string | string[] | undefined> = {}) {
  return {
    client_id: w.clientId,
    code_challenge: await challengeFor(),
    code_challenge_method: 'S256',
    redirect_uri: CLIENT_REDIRECT,
    resource: RESOURCE,
    response_type: 'code',
    scope: 'me:read',
    state: 'xyz',
    ...over,
  };
}
const cfg = (w: World) => ({ issuer: ISSUER, now: w.clock.now, resource: RESOURCE });

describe('startAuthorization', () => {
  it('persists a pending request with a random id, nonce, 10 minute expiry', async () => {
    const w = await makeWorld();
    const r = await startAuthorization(w.db.asDb(), await params(w), cfg(w));
    expect(r.kind).toBe('ok');
    if (r.kind !== 'ok') {
      return;
    }
    expect(r.requestId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(r.consentNonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(r.expiresAt.getTime() - w.clock.now.getTime()).toBe(600_000);
    expect(w.db.rows('oAuthAuthorizationRequest')).toHaveLength(1);
  });

  it('renders an error page (never a redirect) for a bad client or redirect_uri', async () => {
    const w = await makeWorld();
    for (const over of [
      { client_id: '00000000-0000-4000-8000-000000000000' },
      { client_id: 'nope' },
      { client_id: undefined },
      { redirect_uri: 'https://evil.example.com/cb' },
      { redirect_uri: `${CLIENT_REDIRECT}/x` },
      { redirect_uri: undefined },
      { redirect_uri: [CLIENT_REDIRECT, 'https://evil.example.com'] },
    ]) {
      const r = await startAuthorization(w.db.asDb(), await params(w, over), cfg(w));
      expect(r.kind).toBe('error_page');
    }
    expect(w.db.rows('oAuthAuthorizationRequest')).toHaveLength(0);
  });

  it('does not accept a disabled client', async () => {
    const w = await makeWorld();
    w.db.one('oAuthClient').disabledAt = new Date();
    expect((await startAuthorization(w.db.asDb(), await params(w), cfg(w))).kind).toBe(
      'error_page',
    );
  });

  it.each([
    [{ response_type: 'token' }, 'unsupported_response_type'],
    [{ code_challenge: undefined }, 'invalid_request'],
    [{ code_challenge: 'short' }, 'invalid_request'],
    [{ code_challenge_method: 'plain' }, 'invalid_request'],
    [{ code_challenge_method: undefined }, 'invalid_request'],
    [{ resource: undefined }, 'invalid_target'],
    [{ resource: 'https://other.example.com/mcp' }, 'invalid_target'],
    [{ resource: `${RESOURCE}/` }, 'invalid_target'],
    [{ resource: [RESOURCE, RESOURCE] }, 'invalid_target'],
    [{ state: 'x'.repeat(513) }, 'invalid_request'],
    [{ scope: ['me:read', 'me:write'] }, 'invalid_request'],
  ])('redirects %j back with %s, iss and state', async (over, error) => {
    const w = await makeWorld();
    const r = await startAuthorization(w.db.asDb(), await params(w, over as never), cfg(w));
    expect(r.kind).toBe('redirect_error');
    if (r.kind !== 'redirect_error') {
      return;
    }
    expect(r.error).toBe(error);
    const u = new URL(r.redirectUrl);
    expect(u.origin + u.pathname).toBe(CLIENT_REDIRECT);
    expect(u.searchParams.get('error')).toBe(error);
    expect(u.searchParams.get('iss')).toBe(ISSUER);
    expect(w.db.rows('oAuthAuthorizationRequest')).toHaveLength(0);
  });

  it('treats state as optional and returns it verbatim when present', async () => {
    const w = await makeWorld();
    const a = await startAuthorization(w.db.asDb(), await params(w, { state: undefined }), cfg(w));
    expect(a.kind).toBe('ok');
    expect(w.db.rows('oAuthAuthorizationRequest')[0]?.state).toBeNull();
    const b = await startAuthorization(
      w.db.asDb(),
      await params(w, { resource: undefined, state: 'a b&c' }),
      cfg(w),
    );
    expect(b.kind).toBe('redirect_error');
    if (b.kind === 'redirect_error') {
      expect(new URL(b.redirectUrl).searchParams.get('state')).toBe('a b&c');
    }
  });

  it('drops unknown scopes, defaults to me:read, and honours the client ceiling', async () => {
    const w = await makeWorld({ scope: 'me:read me:write' });
    const ok = await startAuthorization(
      w.db.asDb(),
      await params(w, { scope: 'bogus me:write admin:read' }),
      cfg(w),
    );
    expect(ok.kind === 'ok' && ok.scopes).toEqual(['me:write']);
    const none = await startAuthorization(
      w.db.asDb(),
      await params(w, { scope: undefined }),
      cfg(w),
    );
    expect(none.kind === 'ok' && none.scopes).toEqual(['me:read']);
    const denied = await startAuthorization(
      w.db.asDb(),
      await params(w, { scope: 'admin:read' }),
      cfg(w),
    );
    expect(denied.kind === 'redirect_error' && denied.error).toBe('invalid_scope');
  });

  it('accepts a loopback redirect with any port and stores the presented URI', async () => {
    const w = await makeWorld({ redirectUris: ['http://127.0.0.1:1/cb'] });
    const r = await startAuthorization(
      w.db.asDb(),
      await params(w, { redirect_uri: 'http://127.0.0.1:60000/cb' }),
      cfg(w),
    );
    expect(r.kind === 'ok' && r.redirectUri).toBe('http://127.0.0.1:60000/cb');
  });
});

describe('approve / deny', () => {
  async function pending(w: World, over = {}) {
    const r = await startAuthorization(w.db.asDb(), await params(w, over), cfg(w));
    if (r.kind !== 'ok') {
      throw new Error('setup');
    }
    return r;
  }

  it('approve issues a 60 s hashed code, redirects with code+state+iss, audits, records consent', async () => {
    const w = await makeWorld();
    const p = await pending(w);
    const out = await approveAuthorizationRequest(w.db.asDb(), {
      consentNonce: p.consentNonce,
      grantedScopes: p.scopes,
      issuer: ISSUER,
      now: w.clock.now,
      requestId: p.requestId,
      userId: USER_ID,
    });
    const u = new URL(out.redirectUrl);
    expect(u.searchParams.get('code')).toBe(out.code);
    expect(u.searchParams.get('state')).toBe('xyz');
    expect(u.searchParams.get('iss')).toBe(ISSUER);
    const row = w.db.one('oAuthAuthorizationCode');
    expect(row.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(out.code);
    expect((row.expiresAt as Date).getTime() - w.clock.now.getTime()).toBe(60_000);
    expect(w.db.audits('MCP_CONSENT_GRANTED')).toHaveLength(1);
    expect(w.db.auditContexts[0]).toMatchObject({ channel: 'MCP', clientId: w.clientId });
    expect(
      await getRememberedConsent(w.db.asDb(), USER_ID, w.clientId, w.clock.now),
    ).not.toBeNull();
  });

  it('is single use: a second approval or a deny after approval fails', async () => {
    const w = await makeWorld();
    const p = await pending(w);
    const input = {
      consentNonce: p.consentNonce,
      grantedScopes: p.scopes,
      issuer: ISSUER,
      now: w.clock.now,
      requestId: p.requestId,
      userId: USER_ID,
    };
    await approveAuthorizationRequest(w.db.asDb(), input);
    await expect(approveAuthorizationRequest(w.db.asDb(), input)).rejects.toBeInstanceOf(
      OAuthError,
    );
    await expect(
      denyAuthorizationRequest(w.db.asDb(), {
        consentNonce: p.consentNonce,
        issuer: ISSUER,
        now: w.clock.now,
        requestId: p.requestId,
      }),
    ).rejects.toBeInstanceOf(OAuthError);
    expect(w.db.rows('oAuthAuthorizationCode')).toHaveLength(1);
  });

  it('rejects a wrong or missing nonce without consuming the request', async () => {
    const w = await makeWorld();
    const p = await pending(w);
    for (const consentNonce of ['', 'x'.repeat(43), `${p.consentNonce}x`]) {
      await expect(
        approveAuthorizationRequest(w.db.asDb(), {
          consentNonce,
          grantedScopes: p.scopes,
          issuer: ISSUER,
          now: w.clock.now,
          requestId: p.requestId,
          userId: USER_ID,
        }),
      ).rejects.toThrow(/nonce/);
    }
    expect(w.db.rows('oAuthAuthorizationCode')).toHaveLength(0);
    expect(await getPendingRequest(w.db.asDb(), p.requestId, w.clock.now)).not.toBeNull();
  });

  it('rejects expired requests, unknown ids, and ids of the wrong shape', async () => {
    const w = await makeWorld();
    const p = await pending(w);
    const later = new Date(w.clock.now.getTime() + 601_000);
    await expect(
      approveAuthorizationRequest(w.db.asDb(), {
        consentNonce: p.consentNonce,
        grantedScopes: p.scopes,
        issuer: ISSUER,
        now: later,
        requestId: p.requestId,
        userId: USER_ID,
      }),
    ).rejects.toBeInstanceOf(OAuthError);
    expect(await getPendingRequest(w.db.asDb(), p.requestId, later)).toBeNull();
    expect(await getPendingRequest(w.db.asDb(), 'short')).toBeNull();
    expect(await getPendingRequest(w.db.asDb(), undefined)).toBeNull();
    expect(await getPendingRequest(w.db.asDb(), 'A'.repeat(43), w.clock.now)).toBeNull();
  });

  it('grants only a non-empty subset of the requested scopes', async () => {
    const w = await makeWorld();
    const p = await pending(w, { scope: 'me:read me:write' });
    const base = {
      consentNonce: p.consentNonce,
      issuer: ISSUER,
      now: w.clock.now,
      requestId: p.requestId,
      userId: USER_ID,
    };
    await expect(
      approveAuthorizationRequest(w.db.asDb(), { ...base, grantedScopes: [] }),
    ).rejects.toThrow(/subset/);
    await expect(
      approveAuthorizationRequest(w.db.asDb(), { ...base, grantedScopes: ['admin:read'] }),
    ).rejects.toThrow(/subset/);
    const ok = await approveAuthorizationRequest(w.db.asDb(), {
      ...base,
      grantedScopes: ['me:read'],
    });
    expect(w.db.rows('oAuthAuthorizationCode')[0]?.scope).toBe('me:read');
    expect(ok.code).toBeTruthy();
  });

  it('refuses a deactivated user and rolls back (request stays pending)', async () => {
    const w = await makeWorld();
    const p = await pending(w);
    w.db.one('user').deactivatedAt = new Date();
    await expect(
      approveAuthorizationRequest(w.db.asDb(), {
        consentNonce: p.consentNonce,
        grantedScopes: p.scopes,
        issuer: ISSUER,
        now: w.clock.now,
        requestId: p.requestId,
        userId: USER_ID,
      }),
    ).rejects.toThrow(/not active/);
    expect(w.db.rows('oAuthAuthorizationCode')).toHaveLength(0);
  });

  it('deny redirects with access_denied, state and iss, and completes the request', async () => {
    const w = await makeWorld();
    const p = await pending(w);
    const out = await denyAuthorizationRequest(w.db.asDb(), {
      consentNonce: p.consentNonce,
      issuer: ISSUER,
      now: w.clock.now,
      requestId: p.requestId,
    });
    const u = new URL(out.redirectUrl);
    expect(u.searchParams.get('error')).toBe('access_denied');
    expect(u.searchParams.get('state')).toBe('xyz');
    expect(u.searchParams.get('iss')).toBe(ISSUER);
    expect(await getPendingRequest(w.db.asDb(), p.requestId, w.clock.now)).toBeNull();
  });

  it('a step-up scope is granted for this code but never remembered', async () => {
    const w = await makeWorld();
    const p = await pending(w, { scope: 'me:read org:sessions' });
    await approveAuthorizationRequest(w.db.asDb(), {
      consentNonce: p.consentNonce,
      grantedScopes: p.scopes,
      issuer: ISSUER,
      now: w.clock.now,
      requestId: p.requestId,
      userId: USER_ID,
    });
    expect(w.db.rows('oAuthAuthorizationCode')[0]?.scope).toBe('me:read org:sessions');
    expect(
      (await getRememberedConsent(w.db.asDb(), USER_ID, w.clientId, w.clock.now))?.scopes,
    ).toEqual(['me:read']);
  });
});

describe('remembered consent (pre-fill only; no silent approval)', () => {
  it('there is no silent-approval entry point any more', async () => {
    const mod = await import('../src/authorize');
    expect('approveRememberedAuthorization' in mod).toBe(false);
  });

  it('pre-ticks stored non-step-up scopes for the same https redirect, never step-up', async () => {
    const w = await makeWorld();
    await issueFirstTokens(w, { scope: 'me:read me:write' });
    const consent = await getRememberedConsent(w.db.asDb(), USER_ID, w.clientId, w.clock.now);
    const redirectUri = 'https://app.example.com/cb';
    expect(
      evaluateRememberedConsent({
        consent: consent ? { ...consent, redirectUri } : null,
        redirectUri,
        requestedScopes: ['me:read', 'me:write', 'org:sessions'],
      }),
    ).toEqual({ prefill: ['me:read', 'me:write'] });
    expect(
      evaluateRememberedConsent({
        consent: consent ? { ...consent, redirectUri } : null,
        redirectUri,
        requestedScopes: ['team:read'],
      }),
    ).toEqual({ prefill: [] });
  });

  it.each([
    'http://127.0.0.1:5000/cb',
    'http://[::1]:5000/cb',
    'cursor://anysphere.cursor-mcp/oauth/callback',
  ])('still pre-ticks for %s (the screen always needs a click)', async (redirect) => {
    const w = await makeWorld({ redirectUris: [redirect] });
    await issueFirstTokens(w, { redirectUri: redirect, scope: 'me:read' });
    const consent = await getRememberedConsent(w.db.asDb(), USER_ID, w.clientId, w.clock.now);
    expect(
      evaluateRememberedConsent({ consent, redirectUri: redirect, requestedScopes: ['me:read'] }),
    ).toEqual({ prefill: ['me:read'] });
  });

  it('an https IP-literal redirect is not a remembered https client: no pre-fill', () => {
    const consent = {
      grantedAt: new Date(),
      redirectUri: 'https://127.0.0.1/cb',
      scopes: ['me:read' as const],
    };
    for (const uri of ['https://127.0.0.1/cb', 'https://[::1]/cb', 'https://10.0.0.5/cb']) {
      expect(
        evaluateRememberedConsent({
          consent: { ...consent, redirectUri: uri },
          redirectUri: uri,
          requestedScopes: ['me:read'],
        }),
      ).toEqual({ prefill: [] });
    }
  });

  it('consent expires 90 days after the explicit grant and is not renewed by reading it', async () => {
    const w = await makeWorld();
    await issueFirstTokens(w, { scope: 'me:read' });
    const t0 = w.clock.now;
    const later = new Date(t0.getTime() + CONSENT_MAX_AGE_MS - 1000);
    expect(await getRememberedConsent(w.db.asDb(), USER_ID, w.clientId, later)).not.toBeNull();
    const past = new Date(t0.getTime() + CONSENT_MAX_AGE_MS + 1000);
    expect(await getRememberedConsent(w.db.asDb(), USER_ID, w.clientId, past)).toBeNull();
  });

  it('a revoked consent shows the screen again and kills live tokens', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    await revokeConsent(w.db.asDb(), { clientId: w.clientId, now: w.clock.now, userId: USER_ID });
    expect(await getRememberedConsent(w.db.asDb(), USER_ID, w.clientId, w.clock.now)).toBeNull();
    expect(w.db.rows('oAuthToken').every((t) => t.revokedAt)).toBe(true);
    expect(tokens.refresh_token).toBeTruthy();
    expect(w.db.audits('MCP_TOKEN_REVOKED')).toHaveLength(1);
  });

  it('revoking the last family of a client also revokes its stored consent', async () => {
    const w = await makeWorld();
    await issueFirstTokens(w);
    const familyId = String(w.db.one('oAuthToken').familyId);
    expect(await revokeFamily(w.db.asDb(), { familyId, now: w.clock.now, userId: USER_ID })).toBe(
      true,
    );
    expect(await getRememberedConsent(w.db.asDb(), USER_ID, w.clientId, w.clock.now)).toBeNull();
  });

  it('memory does not cross redirect_uris: a different redirect replaces the stored consent', async () => {
    const w = await makeWorld();
    const db = w.db.asDb();
    const now = w.clock.now;
    await recordConsent(db, {
      clientId: w.clientId,
      grantedScopes: ['me:read'],
      now,
      redirectUri: 'https://a.example.com/cb',
      userId: USER_ID,
    });
    await recordConsent(db, {
      clientId: w.clientId,
      grantedScopes: ['me:write'],
      now,
      redirectUri: 'https://a.example.com/cb',
      userId: USER_ID,
    });
    expect((await getRememberedConsent(db, USER_ID, w.clientId, now))?.scopes).toEqual([
      'me:read',
      'me:write',
    ]);
    await recordConsent(db, {
      clientId: w.clientId,
      grantedScopes: ['team:read'],
      now,
      redirectUri: 'https://b.example.com/cb',
      userId: USER_ID,
    });
    const c = await getRememberedConsent(db, USER_ID, w.clientId, now);
    expect(c?.scopes).toEqual(['team:read']);
    expect(c?.redirectUri).toBe('https://b.example.com/cb');
    expect(
      evaluateRememberedConsent({
        consent: c,
        redirectUri: 'https://a.example.com/cb',
        requestedScopes: ['team:read'],
      }),
    ).toEqual({ prefill: [] });
  });
});
