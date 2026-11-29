import { describe, expect, it } from 'vitest';
import { approveAuthorizationRequest, startAuthorization } from '../src/authorize';
import { redeemAuthorizationCode } from '../src/codes';
import { OAuthError } from '../src/errors';
import { listActiveFamilies, revokeAllUserTokens, revokeFamily } from '../src/revocation';
import {
  ACCESS_REVOKED_REASON,
  exchangeAuthorizationCode,
  MAX_REFRESH_SIBLINGS,
  markAccessFirstUse,
  RACE_LOSER_REASON,
  REFRESH_RACE_WINDOW_MS,
  refreshTokens,
  revokeToken,
  verifyAccessToken,
} from '../src/tokens';
import {
  advance,
  challengeFor,
  ISSUER,
  issueFirstTokens,
  makeWorld,
  RESOURCE,
  USER_ID,
  VERIFIER,
  type World,
} from './helpers';

async function codeError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return e instanceof OAuthError ? `${e.code}: ${e.description}` : `other: ${String(e)}`;
  }
  return 'none';
}

async function keysFor(w: World) {
  return [w.keyPair];
}

const refresh = async (w: World, token: string, over: Record<string, unknown> = {}) =>
  (await refreshTokens(w.db.asDb(), w.deps, {
    clientId: w.clientId,
    refreshToken: token,
    ...over,
  })) as Awaited<ReturnType<typeof refreshTokens>> & { refresh_token: string };

describe('authorization_code exchange', () => {
  it('returns a verifiable at+jwt bound to the canonical resource, plus an mcr_ refresh token', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w, { scope: 'me:read me:write' });
    expect(tokens.token_type).toBe('Bearer');
    expect(tokens.expires_in).toBe(600);
    expect(tokens.scope).toBe('me:read me:write');
    expect(tokens.refresh_token).toMatch(/^mcr_[A-Za-z0-9_-]{43}$/);
    const v = await verifyAccessToken(w.db.asDb(), tokens.access_token, {
      audience: RESOURCE,
      issuer: ISSUER,
      keys: await keysFor(w),
      now: w.clock.now,
    });
    expect(v).toMatchObject({
      clientId: w.clientId,
      orgRole: 'MEMBER',
      scopes: ['me:read', 'me:write'],
      userId: USER_ID,
    });
    const rows = w.db.rows('oAuthToken');
    expect(rows.map((r) => r.kind).sort()).toEqual(['ACCESS', 'REFRESH']);
    const refreshRow = rows.find((r) => r.kind === 'REFRESH');
    expect(refreshRow?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(rows)).not.toContain(tokens.refresh_token);
    expect(rows.find((r) => r.kind === 'ACCESS')?.id).toBe(v.jti);
  });

  it('a code cannot be redeemed twice; replay revokes the minted family and audits', async () => {
    const w = await makeWorld();
    const { approved, started, tokens } = await issueFirstTokens(w);
    const again = exchangeAuthorizationCode(w.db.asDb(), w.deps, {
      clientId: w.clientId,
      code: approved.code,
      codeVerifier: VERIFIER,
      redirectUri: started.redirectUri,
    });
    expect(await codeError(again)).toMatch(/^invalid_grant/);
    expect(w.db.rows('oAuthToken').every((t) => t.revokedAt)).toBe(true);
    expect(w.db.audits('MCP_TOKEN_REUSE_DETECTED')).toHaveLength(1);
    expect(await codeError(refresh(w, tokens.refresh_token))).toMatch(/^invalid_grant/);
  });

  it('a used code replayed by ANOTHER client is invalid but does not revoke the victim family', async () => {
    const w = await makeWorld();
    const { approved, started } = await issueFirstTokens(w);
    const other = await w.db.oAuthClient.create({
      data: {
        clientName: 'x',
        grantTypes: ['authorization_code', 'refresh_token'],
        redirectUris: ['https://x.example.com/cb'],
      },
    });
    const err = await codeError(
      exchangeAuthorizationCode(w.db.asDb(), w.deps, {
        clientId: other.id as string,
        code: approved.code,
        codeVerifier: VERIFIER,
        redirectUri: started.redirectUri,
      }),
    );
    expect(err).toMatch(/^invalid_grant/);
    expect(w.db.rows('oAuthToken').every((t) => !t.revokedAt)).toBe(true);
    expect(w.db.audits('MCP_TOKEN_REUSE_DETECTED')).toHaveLength(0);
  });

  it('two concurrent redemptions: exactly one wins', async () => {
    const w = await makeWorld();
    const { approved, started } = await (async () => {
      const s = await startAuthorization(
        w.db.asDb(),
        {
          client_id: w.clientId,
          code_challenge: await challengeFor(),
          code_challenge_method: 'S256',
          redirect_uri: 'https://app.example.com/callback',
          resource: RESOURCE,
          response_type: 'code',
        },
        { issuer: ISSUER, now: w.clock.now, resource: RESOURCE },
      );
      if (s.kind !== 'ok') {
        throw new Error('setup');
      }
      const a = await approveAuthorizationRequest(w.db.asDb(), {
        consentNonce: s.consentNonce,
        grantedScopes: s.scopes,
        issuer: ISSUER,
        now: w.clock.now,
        requestId: s.requestId,
        userId: USER_ID,
      });
      return { approved: a, started: s };
    })();
    const attempt = () =>
      exchangeAuthorizationCode(w.db.asDb(), w.deps, {
        clientId: w.clientId,
        code: approved.code,
        codeVerifier: VERIFIER,
        redirectUri: started.redirectUri,
      });
    const results = await Promise.allSettled([attempt(), attempt()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
  });

  it.each([
    ['wrong verifier', { codeVerifier: 'b'.repeat(43) }],
    ['malformed verifier', { codeVerifier: 'short' }],
    ['other redirect_uri', { redirectUri: 'https://app.example.com/other' }],
    ['other client', { clientId: '00000000-0000-4000-8000-000000000001' }],
    ['garbage code', { code: 'nope' }],
  ])('rejects %s without burning the code', async (_n, over) => {
    const w = await makeWorld();
    const { approved, started } = await (async () => {
      const s = await startAuthorization(
        w.db.asDb(),
        {
          client_id: w.clientId,
          code_challenge: await challengeFor(),
          code_challenge_method: 'S256',
          redirect_uri: 'https://app.example.com/callback',
          resource: RESOURCE,
          response_type: 'code',
        },
        { issuer: ISSUER, now: w.clock.now, resource: RESOURCE },
      );
      if (s.kind !== 'ok') {
        throw new Error('setup');
      }
      return {
        approved: await approveAuthorizationRequest(w.db.asDb(), {
          consentNonce: s.consentNonce,
          grantedScopes: s.scopes,
          issuer: ISSUER,
          now: w.clock.now,
          requestId: s.requestId,
          userId: USER_ID,
        }),
        started: s,
      };
    })();
    const base = {
      clientId: w.clientId,
      code: approved.code,
      codeVerifier: VERIFIER,
      redirectUri: started.redirectUri,
    };
    const err = await codeError(
      exchangeAuthorizationCode(w.db.asDb(), w.deps, { ...base, ...over }),
    );
    expect(err).toMatch(/^(invalid_grant|invalid_client)/);
    // The legitimate holder can still redeem.
    await expect(exchangeAuthorizationCode(w.db.asDb(), w.deps, base)).resolves.toBeTruthy();
  });

  it('rejects an expired code and a wrong resource', async () => {
    const w = await makeWorld();
    const { approved, started } = await issueFirstTokens(w);
    void approved;
    void started;
    const w2 = await makeWorld();
    const s = await startAuthorization(
      w2.db.asDb(),
      {
        client_id: w2.clientId,
        code_challenge: await challengeFor(),
        code_challenge_method: 'S256',
        redirect_uri: 'https://app.example.com/callback',
        resource: RESOURCE,
        response_type: 'code',
      },
      { issuer: ISSUER, now: w2.clock.now, resource: RESOURCE },
    );
    if (s.kind !== 'ok') {
      throw new Error('setup');
    }
    const a = await approveAuthorizationRequest(w2.db.asDb(), {
      consentNonce: s.consentNonce,
      grantedScopes: s.scopes,
      issuer: ISSUER,
      now: w2.clock.now,
      requestId: s.requestId,
      userId: USER_ID,
    });
    const base = {
      clientId: w2.clientId,
      code: a.code,
      codeVerifier: VERIFIER,
      redirectUri: s.redirectUri,
    };
    expect(
      await codeError(
        exchangeAuthorizationCode(w2.db.asDb(), w2.deps, {
          ...base,
          resource: 'https://other.example.com/mcp',
        }),
      ),
    ).toMatch(/^invalid_target/);
    advance(w2, 61_000);
    expect(await codeError(exchangeAuthorizationCode(w2.db.asDb(), w2.deps, base))).toMatch(
      /expired/,
    );
    expect(
      await codeError(
        redeemAuthorizationCode(w2.db.asDb(), { ...base, now: w2.clock.now, resource: RESOURCE }),
      ),
    ).toMatch(/expired/);
  });

  it('refuses a client without the authorization_code grant, a disabled client and a deactivated user', async () => {
    const w = await makeWorld({ grantTypes: ['refresh_token'] });
    expect(
      await codeError(
        exchangeAuthorizationCode(w.db.asDb(), w.deps, {
          clientId: w.clientId,
          code: 'x',
          codeVerifier: VERIFIER,
          redirectUri: 'https://app.example.com/callback',
        }),
      ),
    ).toMatch(/^unauthorized_client/);

    const w2 = await makeWorld();
    w2.db.one('oAuthClient').disabledAt = new Date();
    expect(
      await codeError(
        exchangeAuthorizationCode(w2.db.asDb(), w2.deps, {
          clientId: w2.clientId,
          code: 'x',
          codeVerifier: VERIFIER,
          redirectUri: 'https://app.example.com/callback',
        }),
      ),
    ).toMatch(/^invalid_client/);
  });

  it('refuses to mint for a user deactivated between consent and exchange', async () => {
    const w = await makeWorld();
    const s = await startAuthorization(
      w.db.asDb(),
      {
        client_id: w.clientId,
        code_challenge: await challengeFor(),
        code_challenge_method: 'S256',
        redirect_uri: 'https://app.example.com/callback',
        resource: RESOURCE,
        response_type: 'code',
      },
      { issuer: ISSUER, now: w.clock.now, resource: RESOURCE },
    );
    if (s.kind !== 'ok') {
      throw new Error('setup');
    }
    const a = await approveAuthorizationRequest(w.db.asDb(), {
      consentNonce: s.consentNonce,
      grantedScopes: s.scopes,
      issuer: ISSUER,
      now: w.clock.now,
      requestId: s.requestId,
      userId: USER_ID,
    });
    w.db.one('user').deactivatedAt = new Date();
    expect(
      await codeError(
        exchangeAuthorizationCode(w.db.asDb(), w.deps, {
          clientId: w.clientId,
          code: a.code,
          codeVerifier: VERIFIER,
          redirectUri: s.redirectUri,
        }),
      ),
    ).toMatch(/not active/);
    expect(w.db.rows('oAuthToken')).toHaveLength(0);
  });
});

describe('refresh rotation', () => {
  it('rotates: new pair in the same family, parent consumed, scope preserved', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w, { scope: 'me:read me:write' });
    advance(w, 1000);
    const next = await refresh(w, tokens.refresh_token);
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
    expect(next.scope).toBe('me:read me:write');
    const families = new Set(w.db.rows('oAuthToken').map((r) => r.familyId));
    expect(families.size).toBe(1);
    const parent = w.db.one('oAuthToken', (r) => r.kind === 'REFRESH' && r.parentId === null);
    expect(parent.usedAt).toBeInstanceOf(Date);
    const child = w.db.one('oAuthToken', (r) => r.kind === 'REFRESH' && r.parentId === parent.id);
    expect(child).toBeTruthy();
  });

  it('can downscope but never widen', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w, { scope: 'me:read me:write' });
    expect(
      await codeError(refresh(w, tokens.refresh_token, { scope: 'me:read admin:read' })),
    ).toMatch(/^invalid_scope/);
    const down = await refresh(w, tokens.refresh_token, { scope: 'me:read' });
    expect(down.scope).toBe('me:read');
    expect(await codeError(refresh(w, down.refresh_token, { scope: 'me:read me:write' }))).toMatch(
      /^invalid_scope/,
    );
  });

  it('rejects another client, garbage, a missing grant and a wrong resource', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    const other = await w.db.oAuthClient.create({
      data: {
        clientName: 'x',
        grantTypes: ['authorization_code', 'refresh_token'],
        redirectUris: ['https://x.example.com/cb'],
      },
    });
    expect(await codeError(refresh(w, tokens.refresh_token, { clientId: other.id }))).toMatch(
      /^invalid_grant/,
    );
    // A failed attempt by another client does not consume or revoke anything.
    expect(w.db.rows('oAuthToken').some((r) => r.revokedAt)).toBe(false);
    expect(await codeError(refresh(w, 'nope'))).toMatch(/^invalid_grant/);
    expect(await codeError(refresh(w, 'mcr_nope'))).toMatch(/^invalid_grant/);
    expect(
      await codeError(refresh(w, tokens.refresh_token, { resource: 'https://x.example.com' })),
    ).toMatch(/^invalid_target/);
    await expect(refresh(w, tokens.refresh_token)).resolves.toBeTruthy();
  });

  it('re-checks user, consent and client at refresh time', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    w.db.one('user').deactivatedAt = new Date();
    expect(await codeError(refresh(w, tokens.refresh_token))).toMatch(/not active/);
    w.db.one('user').deactivatedAt = null;
    w.db.one('oAuthConsent').revokedAt = new Date();
    expect(await codeError(refresh(w, tokens.refresh_token))).toMatch(/revoked/);
    w.db.one('oAuthConsent').revokedAt = null;
    w.db.one('oAuthClient').disabledAt = new Date();
    expect(await codeError(refresh(w, tokens.refresh_token))).toMatch(/^invalid_client/);
  });

  it('expires after the 30 day sliding window', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    advance(w, 30 * 24 * 3600_000 + 1000);
    expect(await codeError(refresh(w, tokens.refresh_token))).toMatch(/expired/);
  });

  it('caps a family at 90 days absolute, 30 with GITHUB_ALLOWED_ORG, 8 hours with a step-up scope', async () => {
    const day = 24 * 3600_000;
    const run = async (w: World, scope: string, ms: number) => {
      let t = (await issueFirstTokens(w, { scope })).tokens;
      let elapsed = 0;
      const step = 20 * day;
      // Keep rotating inside the sliding window until the absolute cap bites.
      while (elapsed + step <= ms) {
        advance(w, step);
        elapsed += step;
        t = await refresh(w, t.refresh_token);
      }
      advance(w, ms - elapsed + 1000);
      return codeError(refresh(w, t.refresh_token));
    };
    const w90 = await makeWorld();
    expect(await run(w90, 'me:read', 90 * day)).toMatch(/absolute lifetime|expired/);
    const w30 = await makeWorld();
    w30.deps.githubAllowedOrgSet = true;
    expect(await run(w30, 'me:read', 30 * day)).toMatch(/absolute lifetime|expired/);
    const w8 = await makeWorld();
    const first = (await issueFirstTokens(w8, { scope: 'me:read org:sessions' })).tokens;
    advance(w8, 7 * 3600_000);
    const ok = await refresh(w8, first.refresh_token);
    // Access token never outlives the family: 1 hour left, so a full 10 minute TTL still fits.
    expect(ok.expires_in).toBe(600);
    advance(w8, 3600_000 + 1000);
    expect(await codeError(refresh(w8, ok.refresh_token))).toMatch(/absolute lifetime|expired/);
  });

  it('a downscope cannot lengthen a step-up family', async () => {
    const w = await makeWorld();
    const first = (await issueFirstTokens(w, { scope: 'me:read org:sessions' })).tokens;
    advance(w, 3600_000);
    const down = await refresh(w, first.refresh_token, { scope: 'me:read' });
    advance(w, 8 * 3600_000);
    expect(await codeError(refresh(w, down.refresh_token))).toMatch(/absolute lifetime|expired/);
  });
});

describe('refresh reuse detection and the race window', () => {
  it('reuse outside the 30 s window revokes the whole family and audits', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    const next = await refresh(w, tokens.refresh_token);
    advance(w, REFRESH_RACE_WINDOW_MS + 1000);
    expect(await codeError(refresh(w, tokens.refresh_token))).toMatch(/reuse detected/);
    expect(w.db.rows('oAuthToken').every((r) => r.revokedAt)).toBe(true);
    expect(w.db.audits('MCP_TOKEN_REUSE_DETECTED')).toHaveLength(1);
    // The legitimate newest token is dead too.
    expect(await codeError(refresh(w, next.refresh_token))).toMatch(/^invalid_grant/);
  });

  it('concurrent refresh by the same client inside the window yields a sibling, audited as a race', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    advance(w, 1000);
    const [a, b] = await Promise.all([
      refresh(w, tokens.refresh_token),
      refresh(w, tokens.refresh_token),
    ]);
    expect(a.refresh_token).not.toBe(b.refresh_token);
    expect(w.db.audits('MCP_TOKEN_REFRESH_RACE')).toHaveLength(1);
    expect(w.db.audits('MCP_TOKEN_REUSE_DETECTED')).toHaveLength(0);
    const parent = w.db.one('oAuthToken', (r) => r.kind === 'REFRESH' && r.parentId === null);
    const kids = w.db
      .rows('oAuthToken')
      .filter((r) => r.kind === 'REFRESH' && r.parentId === parent.id);
    expect(kids).toHaveLength(2);
    expect(new Set(w.db.rows('oAuthToken').map((r) => r.familyId)).size).toBe(1);
    // First use wins: the sibling used first continues the family; the other is retired.
    await expect(refresh(w, a.refresh_token)).resolves.toBeTruthy();
    expect(await codeError(refresh(w, b.refresh_token))).toMatch(/^invalid_grant/);
    expect(w.db.audits('MCP_TOKEN_REUSE_DETECTED')).toHaveLength(0);
  });

  it('first use wins: the loser is race_loser, inside the window a plain failure, later reuse that revokes the family', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    advance(w, 1000);
    const a = await refresh(w, tokens.refresh_token);
    const b = await refresh(w, tokens.refresh_token); // sibling inside the window
    const winner = await refresh(w, a.refresh_token); // a is used first
    const losers = w.db.rows('oAuthToken').filter((r) => r.revokedReason === RACE_LOSER_REASON);
    expect(losers).toHaveLength(2); // sibling refresh + its access row
    // The family is NOT revoked and the winner's chain keeps working.
    await expect(refresh(w, winner.refresh_token)).resolves.toBeTruthy();
    advance(w, REFRESH_RACE_WINDOW_MS + 1000);
    // A loser replayed after the window is a parallel branch: reuse, family revoked.
    expect(await codeError(refresh(w, b.refresh_token))).toMatch(/reuse detected/);
    expect(w.db.audits('MCP_TOKEN_REUSE_DETECTED')).toHaveLength(1);
    expect(w.db.rows('oAuthToken').every((r) => r.revokedAt)).toBe(true);
  });

  it('first use of a sibling ACCESS token retires the other sibling branch', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    advance(w, 1000);
    const a = await refresh(w, tokens.refresh_token);
    const b = await refresh(w, tokens.refresh_token);
    const bRefresh = w.db
      .rows('oAuthToken')
      .filter((r) => r.kind === 'REFRESH' && r.parentId !== null)
      .at(-1);
    const bAccess = w.db.one(
      'oAuthToken',
      (r) => r.kind === 'ACCESS' && r.parentId === bRefresh?.id,
    );
    await markAccessFirstUse(w.db.asDb(), String(bAccess.id), w.clock.now);
    // b's chain won; a's sibling is retired.
    expect(
      w.db.rows('oAuthToken').filter((r) => r.revokedReason === RACE_LOSER_REASON),
    ).toHaveLength(2);
    expect(await codeError(refresh(w, a.refresh_token))).toMatch(/^invalid_grant/);
    await expect(refresh(w, b.refresh_token)).resolves.toBeTruthy();
  });

  it('a downscope never lengthens a step-up family across two hops', async () => {
    const w = await makeWorld();
    const first = (await issueFirstTokens(w, { scope: 'me:read org:sessions' })).tokens;
    advance(w, 3600_000);
    const down = await refresh(w, first.refresh_token, { scope: 'me:read' });
    advance(w, 3600_000);
    const hop2 = await refresh(w, down.refresh_token); // still 8 h family
    advance(w, 7 * 3600_000);
    expect(await codeError(refresh(w, hop2.refresh_token))).toMatch(/absolute lifetime|expired/);
  });

  it('omits refresh_token when the client never registered the refresh_token grant', async () => {
    const w = await makeWorld({ grantTypes: ['authorization_code'] });
    const { tokens } = await issueFirstTokens(w);
    expect(tokens.refresh_token).toBeUndefined();
    expect(tokens.access_token).toBeTruthy();
  });

  it('treats a replay as reuse once the child refresh token has been used', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    const next = await refresh(w, tokens.refresh_token);
    await refresh(w, next.refresh_token); // child used
    expect(await codeError(refresh(w, tokens.refresh_token))).toMatch(/reuse detected/);
    expect(w.db.rows('oAuthToken').every((r) => r.revokedAt)).toBe(true);
  });

  it('treats a replay as reuse once the child ACCESS token has been used', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    await refresh(w, tokens.refresh_token);
    const childAccess = w.db.one(
      'oAuthToken',
      (r) =>
        r.kind === 'ACCESS' &&
        w.db.rows('oAuthToken').some((p) => p.id === r.parentId && p.parentId !== null),
    );
    childAccess.lastUsedAt = new Date(w.clock.now);
    advance(w, 1000);
    expect(await codeError(refresh(w, tokens.refresh_token))).toMatch(/reuse detected/);
    expect(w.db.audits('MCP_TOKEN_REUSE_DETECTED')).toHaveLength(1);
  });

  it('a different client replaying a used token never gets a sibling', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    await refresh(w, tokens.refresh_token);
    const other = await w.db.oAuthClient.create({
      data: {
        clientName: 'x',
        grantTypes: ['authorization_code', 'refresh_token'],
        redirectUris: ['https://x.example.com/cb'],
      },
    });
    expect(await codeError(refresh(w, tokens.refresh_token, { clientId: other.id }))).toMatch(
      /^invalid_grant/,
    );
    expect(w.db.audits('MCP_TOKEN_REFRESH_RACE')).toHaveLength(0);
  });

  it('bounds the number of siblings inside the window', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    for (let i = 0; i < MAX_REFRESH_SIBLINGS; i++) {
      await refresh(w, tokens.refresh_token);
    }
    expect(await codeError(refresh(w, tokens.refresh_token))).toMatch(/reuse detected/);
  });

  it('a replay after family revocation is just invalid_grant', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    await refresh(w, tokens.refresh_token);
    await revokeAllUserTokens(w.db.asDb(), USER_ID, 'x', w.clock.now);
    expect(await codeError(refresh(w, tokens.refresh_token))).toMatch(/^invalid_grant/);
  });
});

describe('verifyAccessToken', () => {
  it('fails after revocation, family revocation, deactivation, expiry and for the wrong audience', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    const keys = await keysFor(w);
    const verify = (over: Partial<{ audience: string; now: Date }> = {}) =>
      verifyAccessToken(w.db.asDb(), tokens.access_token, {
        audience: RESOURCE,
        issuer: ISSUER,
        keys,
        now: w.clock.now,
        ...over,
      });
    await expect(verify()).resolves.toBeTruthy();
    await expect(verify({ audience: 'https://other.example.com/mcp' })).rejects.toThrow();
    await expect(verify({ now: new Date(w.clock.now.getTime() + 11 * 60_000) })).rejects.toThrow();

    const access = w.db.one('oAuthToken', (r) => r.kind === 'ACCESS');
    access.revokedAt = new Date();
    await expect(verify()).rejects.toThrow(/revoked/);
    access.revokedAt = null;

    w.db.one('user').deactivatedAt = new Date();
    await expect(verify()).rejects.toThrow(/revoked/);
    w.db.one('user').deactivatedAt = null;

    w.db.one('oAuthClient').disabledAt = new Date();
    await expect(verify()).rejects.toThrow(/revoked/);
    w.db.one('oAuthClient').disabledAt = null;

    // A sibling row that escaped a family revocation is still caught.
    w.db.one('oAuthToken', (r) => r.kind === 'REFRESH').revokedAt = new Date();
    w.db.one('oAuthToken', (r) => r.kind === 'REFRESH').revokedReason = 'refresh_reuse';
    await expect(verify()).rejects.toThrow(/revoked/);
  });

  it('rejects a token signed by another key', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    const w2 = await makeWorld();
    await expect(
      verifyAccessToken(w.db.asDb(), tokens.access_token, {
        audience: RESOURCE,
        issuer: ISSUER,
        keys: await keysFor(w2),
        now: w.clock.now,
      }),
    ).rejects.toThrow();
  });
});

describe('revocation', () => {
  it('revoking a refresh token revokes the family; revoking an access token revokes only its jti', async () => {
    const w = await makeWorld();
    const keys = await keysFor(w);
    const base = {
      audience: RESOURCE,
      clientId: w.clientId,
      issuer: ISSUER,
      keys,
      now: w.clock.now,
    };
    const a = (await issueFirstTokens(w)).tokens;
    await revokeToken(w.db.asDb(), {
      ...base,
      token: a.access_token,
      tokenTypeHint: 'access_token',
    });
    const rows = w.db.rows('oAuthToken');
    expect(rows.filter((r) => r.revokedAt)).toHaveLength(1);
    expect(rows.find((r) => r.revokedAt)?.revokedReason).toBe(ACCESS_REVOKED_REASON);
    // The refresh token still works: access-only revocation is not family revocation.
    const b = await refresh(w, a.refresh_token);
    await revokeToken(w.db.asDb(), { ...base, token: b.refresh_token });
    expect(w.db.rows('oAuthToken').every((r) => r.revokedAt)).toBe(true);
    expect(await codeError(refresh(w, b.refresh_token))).toMatch(/^invalid_grant/);
    expect(w.db.audits('MCP_TOKEN_REVOKED').length).toBe(2);
  });

  it('honours a wrong token_type_hint by trying the other type', async () => {
    const w = await makeWorld();
    const keys = await keysFor(w);
    const a = (await issueFirstTokens(w)).tokens;
    await revokeToken(w.db.asDb(), {
      audience: RESOURCE,
      clientId: w.clientId,
      issuer: ISSUER,
      keys,
      now: w.clock.now,
      token: a.refresh_token,
      tokenTypeHint: 'access_token',
    });
    expect(w.db.rows('oAuthToken').every((r) => r.revokedAt)).toBe(true);
  });

  it('ignores a mismatched client_id, unknown tokens and junk (always resolves, no effect)', async () => {
    const w = await makeWorld();
    const keys = await keysFor(w);
    const a = (await issueFirstTokens(w)).tokens;
    const other = '00000000-0000-4000-8000-000000000009';
    for (const token of [
      a.refresh_token,
      a.access_token,
      'mcr_unknown',
      'junk',
      '',
      'x'.repeat(5000),
    ]) {
      await expect(
        revokeToken(w.db.asDb(), {
          audience: RESOURCE,
          clientId: other,
          issuer: ISSUER,
          keys,
          now: w.clock.now,
          token,
        }),
      ).resolves.toBeUndefined();
    }
    expect(w.db.rows('oAuthToken').some((r) => r.revokedAt)).toBe(false);
  });

  it('user-initiated family revoke checks ownership and audits; connections list shows live families', async () => {
    const w = await makeWorld();
    await issueFirstTokens(w);
    const live = await listActiveFamilies(w.db.asDb(), USER_ID, w.clock.now);
    expect(live).toHaveLength(1);
    const famId = live[0]?.familyId ?? '';
    expect(
      await revokeFamily(w.db.asDb(), {
        familyId: famId,
        now: w.clock.now,
        userId: '22222222-2222-4222-8222-222222222222',
      }),
    ).toBe(false);
    expect(w.db.rows('oAuthToken').some((r) => r.revokedAt)).toBe(false);
    expect(
      await revokeFamily(w.db.asDb(), { familyId: famId, now: w.clock.now, userId: USER_ID }),
    ).toBe(true);
    expect(w.db.rows('oAuthToken').every((r) => r.revokedAt)).toBe(true);
    expect(await listActiveFamilies(w.db.asDb(), USER_ID, w.clock.now)).toHaveLength(0);
    expect(w.db.audits('MCP_TOKEN_REVOKED')).toHaveLength(1);
  });
});
