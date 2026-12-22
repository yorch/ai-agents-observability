import { describe, expect, it } from 'vitest';
import { approveAuthorizationRequest, startAuthorization } from '../src/authorize';
import { redeemAuthorizationCode } from '../src/codes';
import { OAuthError } from '../src/errors';
import {
  ACCESS_REVOKED_REASON,
  listActiveFamilies,
  revokeAllUserTokens,
  revokeFamily,
} from '../src/revocation';
import {
  exchangeAuthorizationCode,
  MAX_LIVE_FAMILIES_PER_USER_CLIENT,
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

describe('strict refresh rotation', () => {
  it('a rotated token presented again at any time revokes the whole family and audits', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    const next = await refresh(w, tokens.refresh_token);
    advance(w, 1000);
    expect(await codeError(refresh(w, tokens.refresh_token))).toMatch(/reuse detected/);
    expect(w.db.rows('oAuthToken').every((r) => r.revokedAt)).toBe(true);
    expect(w.db.audits('MCP_TOKEN_REUSE_DETECTED')).toHaveLength(1);
    // The legitimate newest token is dead too, and does not alert again.
    expect(await codeError(refresh(w, next.refresh_token))).toMatch(/^invalid_grant/);
    expect(w.db.audits('MCP_TOKEN_REUSE_DETECTED')).toHaveLength(1);
  });

  it('there is no grace window: an immediate replay (client retry of the same token) is reuse', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    await refresh(w, tokens.refresh_token);
    // Same clock tick, same client, same token: the documented cost of strict rotation.
    expect(await codeError(refresh(w, tokens.refresh_token))).toMatch(/reuse detected/);
    expect(w.db.audits('MCP_TOKEN_REUSE_DETECTED')).toHaveLength(1);
    expect(w.db.rows('oAuthToken').every((r) => r.revokedAt)).toBe(true);
  });

  it('two concurrent presentations of one token: exactly one wins, the family is then revoked', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    advance(w, 1000);
    const results = await Promise.allSettled([
      refresh(w, tokens.refresh_token),
      refresh(w, tokens.refresh_token),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(w.db.audits('MCP_TOKEN_REUSE_DETECTED')).toHaveLength(1);
    expect(w.db.rows('oAuthToken').every((r) => r.revokedAt)).toBe(true);
    // The winner's new token died with the family.
    const winner = results.find((r) => r.status === 'fulfilled');
    const rt = (winner as PromiseFulfilledResult<{ refresh_token: string }>).value.refresh_token;
    expect(await codeError(refresh(w, rt))).toMatch(/^invalid_grant/);
  });

  it('a rotated token is reuse even after it has expired', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    await refresh(w, tokens.refresh_token);
    advance(w, 40 * 24 * 3600_000);
    expect(await codeError(refresh(w, tokens.refresh_token))).toMatch(/reuse detected/);
  });

  it('a single legitimate refresh chain keeps working and mints exactly one child each hop', async () => {
    const w = await makeWorld();
    let t = (await issueFirstTokens(w)).tokens;
    for (let i = 0; i < 4; i++) {
      advance(w, 1000);
      t = await refresh(w, t.refresh_token);
    }
    expect(w.db.audits('MCP_TOKEN_REUSE_DETECTED')).toHaveLength(0);
    expect(w.db.rows('oAuthToken').filter((r) => r.kind === 'REFRESH')).toHaveLength(5);
    expect(w.db.rows('oAuthToken').filter((r) => r.revokedAt)).toHaveLength(0);
  });

  it('every row of a family carries the same absolute deadline', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    advance(w, 3600_000);
    await refresh(w, tokens.refresh_token);
    const deadlines = new Set(
      w.db.rows('oAuthToken').map((r) => (r.absoluteExpiresAt as Date).getTime()),
    );
    expect(deadlines.size).toBe(1);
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

  it('a different client replaying a used token gets invalid_grant and kills nothing', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    const next = await refresh(w, tokens.refresh_token);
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
    expect(w.db.audits('MCP_TOKEN_REUSE_DETECTED')).toHaveLength(0);
    await expect(refresh(w, next.refresh_token)).resolves.toBeTruthy();
  });

  it('a replay after family revocation is just invalid_grant (no second alert)', async () => {
    const w = await makeWorld();
    const { tokens } = await issueFirstTokens(w);
    await refresh(w, tokens.refresh_token);
    await revokeAllUserTokens(w.db.asDb(), USER_ID, 'x', w.clock.now);
    expect(await codeError(refresh(w, tokens.refresh_token))).toMatch(/^invalid_grant/);
    expect(w.db.audits('MCP_TOKEN_REUSE_DETECTED')).toHaveLength(0);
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

  it('a family that is refused everywhere is not listed as connected', async () => {
    const w = await makeWorld();
    await issueFirstTokens(w);
    // One access token revoked on its own does not end the family.
    const access = w.db.one('oAuthToken', (r) => r.kind === 'ACCESS');
    Object.assign(access, { revokedAt: w.clock.now, revokedReason: 'access_revoked' });
    expect(await listActiveFamilies(w.db.asDb(), USER_ID, w.clock.now)).toHaveLength(1);
    // A family-level revocation that missed the live refresh row does.
    access.revokedReason = 'refresh_reuse';
    expect(await listActiveFamilies(w.db.asDb(), USER_ID, w.clock.now)).toHaveLength(0);
  });
});

describe('per-(user, client) live family cap', () => {
  /** Run `n` full authorize+exchange flows; return the new family ids in order. */
  async function mintFamilies(w: World, n: number) {
    const seen = new Set(w.db.rows('oAuthToken').map((r) => String(r.familyId)));
    const out: string[] = [];
    for (let i = 0; i < n; i++) {
      advance(w, 1000);
      await issueFirstTokens(w);
      for (const r of w.db.rows('oAuthToken')) {
        if (!seen.has(String(r.familyId))) {
          seen.add(String(r.familyId));
          out.push(String(r.familyId));
        }
      }
    }
    return out;
  }
  const liveFamilies = (w: World) =>
    new Set(
      w.db
        .rows('oAuthToken')
        .filter((r) => r.kind === 'REFRESH' && !r.revokedAt && (r.expiresAt as Date) > w.clock.now)
        .map((r) => r.familyId),
    );

  it('allows exactly the cap, then evicts the oldest family on the next exchange', async () => {
    const w = await makeWorld();
    const fams = await mintFamilies(w, MAX_LIVE_FAMILIES_PER_USER_CLIENT);
    expect(liveFamilies(w).size).toBe(MAX_LIVE_FAMILIES_PER_USER_CLIENT);
    expect(w.db.audits('MCP_TOKEN_REVOKED')).toHaveLength(0);

    advance(w, 1000);
    await issueFirstTokens(w);
    const live = liveFamilies(w);
    expect(live.size).toBe(MAX_LIVE_FAMILIES_PER_USER_CLIENT);
    expect(live.has(fams[0])).toBe(false);
    expect(live.has(fams[1])).toBe(true);
    const evicted = w.db.rows('oAuthToken').filter((r) => r.familyId === fams[0]);
    expect(evicted.every((r) => r.revokedAt && r.revokedReason === 'family_cap')).toBe(true);
    const audits = w.db.audits('MCP_TOKEN_REVOKED');
    expect(audits).toHaveLength(1);
    expect(audits[0]?.justification).toBe('family_cap');
  });

  it('a recently rotated family is not the oldest', async () => {
    const w = await makeWorld();
    const first = await issueFirstTokens(w);
    const firstFamily = String(w.db.rows('oAuthToken')[0]?.familyId);
    const rest = await mintFamilies(w, MAX_LIVE_FAMILIES_PER_USER_CLIENT - 1);
    advance(w, 1000);
    await refresh(w, first.tokens.refresh_token); // the first family is now the freshest
    advance(w, 1000);
    await issueFirstTokens(w);
    const live = liveFamilies(w);
    expect(live.size).toBe(MAX_LIVE_FAMILIES_PER_USER_CLIENT);
    expect(live.has(firstFamily)).toBe(true);
    expect(live.has(rest[0] as string)).toBe(false);
  });

  it('does not touch another client or another user', async () => {
    const w = await makeWorld();
    const other = await w.db.oAuthClient.create({
      data: {
        clientName: 'o',
        grantTypes: ['refresh_token'],
        redirectUris: ['https://o.example.com/cb'],
      },
    });
    for (let i = 0; i < MAX_LIVE_FAMILIES_PER_USER_CLIENT; i++) {
      await w.db.oAuthToken.create({
        data: {
          clientId: other.id,
          expiresAt: new Date(w.clock.now.getTime() + 1e9),
          familyId: `00000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`,
          issuedAt: w.clock.now,
          kind: 'REFRESH',
          scope: 'me:read',
          tokenHash: `h${i}`,
          userId: USER_ID,
        },
      });
    }
    await mintFamilies(w, MAX_LIVE_FAMILIES_PER_USER_CLIENT + 1);
    expect(
      w.db.rows('oAuthToken').filter((r) => r.clientId === other.id && r.revokedAt),
    ).toHaveLength(0);
  });

  it('expired and already-revoked families do not count toward the cap', async () => {
    const w = await makeWorld();
    const stale = await mintFamilies(w, 2);
    advance(w, 200 * 86_400_000); // both are past their absolute deadline
    const fams = await mintFamilies(w, 3);
    expect(stale).toHaveLength(2);
    await revokeFamily(w.db.asDb(), {
      familyId: fams[0] as string,
      now: w.clock.now,
      userId: USER_ID,
    });
    await mintFamilies(w, MAX_LIVE_FAMILIES_PER_USER_CLIENT - 3 + 1);
    expect(liveFamilies(w).size).toBe(MAX_LIVE_FAMILIES_PER_USER_CLIENT);
    expect(w.db.rows('oAuthToken').some((r) => r.revokedReason === 'family_cap')).toBe(false);
  });
});
