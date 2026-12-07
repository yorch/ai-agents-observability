import { verifyMcpAccessJwt } from '@ai-agents-observability/auth/server';
import { describe, expect, it } from 'vitest';

import {
  authorizeAndApprove,
  firstTokens,
  ISSUER,
  makeHarness,
  REDIRECT,
  RESOURCE,
  registerClient,
  type TokenBody,
  VERIFIER,
} from './harness';

const refresh = (clientId: string, refreshToken: string, extra: Record<string, string> = {}) => ({
  client_id: clientId,
  grant_type: 'refresh_token',
  refresh_token: refreshToken,
  ...extra,
});

describe('POST /oauth/token authorization_code', () => {
  it('exchanges a code for a verifiable access token and a refresh token', async () => {
    const h = await makeHarness();
    const clientId = await registerClient(h);
    const t = await firstTokens(h, clientId);

    expect(t.token_type).toBe('Bearer');
    expect(t.refresh_token.startsWith('mcr_')).toBe(true);
    expect(t.scope).toBe('me:read');
    const payload = await verifyMcpAccessJwt(t.access_token, {
      audience: RESOURCE,
      issuer: ISSUER,
      keys: h.deps.publicKeys,
      now: Math.floor(h.clock.now.getTime() / 1000),
    });
    expect(payload.clientId).toBe(clientId);
  });

  it('sends no-store headers on success and on error', async () => {
    const h = await makeHarness();
    const clientId = await registerClient(h);
    const { code } = await authorizeAndApprove(h, clientId);
    const ok = await h.form('/oauth/token', {
      client_id: clientId,
      code,
      code_verifier: VERIFIER,
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT,
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(ok.headers.get('pragma')).toBe('no-cache');
    const bad = await h.form('/oauth/token', { client_id: clientId, grant_type: 'password' });
    expect(bad.status).toBe(400);
    expect(bad.headers.get('cache-control')).toBe('no-store');
  });

  it('rejects a code replay with invalid_grant and revokes the family', async () => {
    const h = await makeHarness();
    const clientId = await registerClient(h);
    const { code } = await authorizeAndApprove(h, clientId);
    const body = {
      client_id: clientId,
      code,
      code_verifier: VERIFIER,
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT,
    };
    const first = await h.form('/oauth/token', body);
    const t = (await first.json()) as TokenBody;
    const second = await h.form('/oauth/token', body);
    expect(second.status).toBe(400);
    expect(((await second.json()) as { error: string }).error).toBe('invalid_grant');
    // The tokens minted from the replayed code no longer refresh.
    const r = await h.form('/oauth/token', refresh(clientId, t.refresh_token));
    expect(((await r.json()) as { error: string }).error).toBe('invalid_grant');
  });

  it('fails PKCE with a wrong verifier, wrong redirect_uri and wrong resource', async () => {
    const h = await makeHarness();
    const clientId = await registerClient(h);
    const { code } = await authorizeAndApprove(h, clientId);
    const base = {
      client_id: clientId,
      code,
      code_verifier: VERIFIER,
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT,
    };
    const wrongVerifier = await h.form('/oauth/token', { ...base, code_verifier: 'w'.repeat(50) });
    expect(((await wrongVerifier.json()) as { error: string }).error).toBe('invalid_grant');
    const wrongRedirect = await h.form('/oauth/token', {
      ...base,
      redirect_uri: 'https://app.example.com/other',
    });
    expect(((await wrongRedirect.json()) as { error: string }).error).toBe('invalid_grant');
    const wrongResource = await h.form('/oauth/token', {
      ...base,
      resource: 'https://evil.example/mcp',
    });
    expect(((await wrongResource.json()) as { error: string }).error).toBe('invalid_target');
    // None of the failed attempts burned the legitimate holder's code.
    expect((await h.form('/oauth/token', base)).status).toBe(200);
  });

  it('answers RFC 6749 errors for malformed requests', async () => {
    const h = await makeHarness();
    const clientId = await registerClient(h);
    const err = async (res: Response) => ((await res.json()) as { error: string }).error;

    expect(await err(await h.form('/oauth/token', { client_id: clientId }))).toBe(
      'unsupported_grant_type',
    );
    expect(
      await err(
        await h.form('/oauth/token', { client_id: clientId, grant_type: 'authorization_code' }),
      ),
    ).toBe('invalid_request');
    const unknown = await h.form('/oauth/token', {
      client_id: '00000000-0000-4000-8000-000000000000',
      code: 'x',
      code_verifier: VERIFIER,
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT,
    });
    expect(unknown.status).toBe(401);
    expect(await err(unknown)).toBe('invalid_client');
    expect(await err(await h.form('/oauth/token', { grant_type: 'refresh_token' }))).toBe(
      'invalid_client',
    );

    const json = await h.req('/oauth/token', {
      body: JSON.stringify({ grant_type: 'refresh_token' }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });
    expect(json.status).toBe(400);
    expect(await err(json)).toBe('invalid_request');

    const dup = await h.req('/oauth/token', {
      body: `client_id=${clientId}&grant_type=refresh_token&grant_type=authorization_code`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    });
    expect(await err(dup)).toBe('invalid_request');

    const huge = await h.req('/oauth/token', {
      body: `client_id=${clientId}&junk=${'a'.repeat(40_000)}`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    });
    expect(huge.status).toBe(413);
  });

  it('is POST only', async () => {
    const h = await makeHarness();
    expect((await h.req('/oauth/token')).status).toBe(404);
  });
});

describe('POST /oauth/token refresh_token', () => {
  it('rotates the refresh token and the old one is single use', async () => {
    const h = await makeHarness();
    const clientId = await registerClient(h);
    const t = await firstTokens(h, clientId);

    const res = await h.form('/oauth/token', refresh(clientId, t.refresh_token));
    expect(res.status).toBe(200);
    const next = (await res.json()) as TokenBody;
    expect(next.refresh_token).not.toBe(t.refresh_token);
    expect(next.access_token).not.toBe(t.access_token);
  });

  it('detects reuse outside the grace window and revokes the family', async () => {
    const h = await makeHarness();
    const clientId = await registerClient(h);
    const t = await firstTokens(h, clientId);
    const next = (await (
      await h.form('/oauth/token', refresh(clientId, t.refresh_token))
    ).json()) as TokenBody;

    h.clock.now = new Date(h.clock.now.getTime() + 60_000);
    const replay = await h.form('/oauth/token', refresh(clientId, t.refresh_token));
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as { error: string }).error).toBe('invalid_grant');
    const after = await h.form('/oauth/token', refresh(clientId, next.refresh_token));
    expect(((await after.json()) as { error: string }).error).toBe('invalid_grant');
    expect(h.db.audits('MCP_TOKEN_REUSE_DETECTED')).toHaveLength(1);
  });

  it('may downscope but never widen', async () => {
    const h = await makeHarness();
    const clientId = await registerClient(h);
    const t = await firstTokens(h, clientId);
    const widen = await h.form(
      '/oauth/token',
      refresh(clientId, t.refresh_token, { scope: 'me:read team:read' }),
    );
    expect(widen.status).toBe(400);
    expect(((await widen.json()) as { error: string }).error).toBe('invalid_scope');
  });

  it('refuses a refresh token presented by another client', async () => {
    const h = await makeHarness();
    const a = await registerClient(h);
    const b = await registerClient(h);
    const t = await firstTokens(h, a);
    const res = await h.form('/oauth/token', refresh(b, t.refresh_token));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_grant');
  });
});

describe('token endpoint rate limiting', () => {
  it('limits per IP and recovers after the window', async () => {
    const h = await makeHarness({
      config: { mcp_rate_token_per_min_client: 1000, mcp_rate_token_per_min_ip: 5 },
    });
    const clientId = await registerClient(h);
    for (let i = 0; i < 5; i++) {
      expect(
        (await h.form('/oauth/token', refresh(clientId, 'mcr_x'), { ip: '198.51.100.1' })).status,
      ).toBe(400);
    }
    const limited = await h.form('/oauth/token', refresh(clientId, 'mcr_x'), {
      ip: '198.51.100.1',
    });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    h.clock.now = new Date(h.clock.now.getTime() + 61_000);
    expect(
      (await h.form('/oauth/token', refresh(clientId, 'mcr_x'), { ip: '198.51.100.1' })).status,
    ).toBe(400);
  });

  it('an attacker hammering a client_id cannot lock that client out for other IPs', async () => {
    const h = await makeHarness({
      config: {
        mcp_rate_token_failures_per_15min: 3,
        mcp_rate_token_per_min_client: 5,
        mcp_rate_token_per_min_ip: 1000,
      },
    });
    const clientId = await registerClient(h);
    const t = await firstTokens(h, clientId);

    // The attacker burns the failure budget and the request budget from their own IP.
    for (let i = 0; i < 12; i++) {
      await h.form('/oauth/token', refresh(clientId, 'mcr_bogus'), { ip: '192.0.2.66' });
    }
    expect(
      (await h.form('/oauth/token', refresh(clientId, 'mcr_bogus'), { ip: '192.0.2.66' })).status,
    ).toBe(429);

    // The legitimate user, on another IP, is unaffected.
    const ok = await h.form('/oauth/token', refresh(clientId, t.refresh_token), {
      ip: '198.51.100.20',
    });
    expect(ok.status).toBe(200);
  });

  it('NAT: one client burning its failure budget does not block another client behind the same IP', async () => {
    const h = await makeHarness({
      config: {
        mcp_rate_token_failures_per_15min: 3,
        mcp_rate_token_failures_per_15min_ip: 50,
        mcp_rate_token_per_min_client: 1000,
        mcp_rate_token_per_min_ip: 1000,
      },
    });
    const broken = await registerClient(h);
    const healthy = await registerClient(h);
    const t = await firstTokens(h, healthy);
    for (let i = 0; i < 6; i++) {
      await h.form('/oauth/token', refresh(broken, 'mcr_bogus'), { ip: '203.0.113.9' });
    }
    expect(
      (await h.form('/oauth/token', refresh(broken, 'mcr_bogus'), { ip: '203.0.113.9' })).status,
    ).toBe(429);
    const ok = await h.form('/oauth/token', refresh(healthy, t.refresh_token), {
      ip: '203.0.113.9',
    });
    expect(ok.status).toBe(200);
  });

  it('the per-IP failure ceiling still stops one IP spraying many client ids', async () => {
    const h = await makeHarness({
      config: {
        mcp_rate_token_failures_per_15min: 3,
        mcp_rate_token_failures_per_15min_ip: 5,
        mcp_rate_token_per_min_client: 1000,
        mcp_rate_token_per_min_ip: 1000,
      },
    });
    let last = 0;
    for (let i = 0; i < 8; i++) {
      last = (
        await h.form('/oauth/token', refresh(crypto.randomUUID(), 'mcr_bogus'), {
          ip: '203.0.113.10',
        })
      ).status;
    }
    expect(last).toBe(429);
  });

  it('a /48 rotating /64s gets a bounded (client, IP) failure budget, not a fresh one per /64', async () => {
    const h = await makeHarness({
      config: {
        mcp_rate_ipv6_prefix_ceiling_multiplier: 2, // per-(client,/48) failures: 3 * 2 = 6
        mcp_rate_token_failures_per_15min: 3,
        mcp_rate_token_failures_per_15min_ip: 1000,
        mcp_rate_token_per_min_client: 1000,
        mcp_rate_token_per_min_ip: 1000,
      },
    });
    const clientId = await registerClient(h);
    let failed = 0; // requests that reached the grant (400); the rest were 429
    for (let sub = 0; sub < 12; sub++) {
      const res = await h.form('/oauth/token', refresh(clientId, 'mcr_bogus'), {
        ip: `2001:db8:abcd:${sub}::1`,
      });
      failed += res.status === 400 ? 1 : 0;
    }
    expect(failed).toBe(6);
    // A different /48 has its own budget for the same client.
    expect(
      (
        await h.form('/oauth/token', refresh(clientId, 'mcr_bogus'), {
          ip: '2001:db8:abce:0::1',
        })
      ).status,
    ).toBe(400);
  });

  it('a /48 rotating /64s gets a bounded (client, IP) request budget', async () => {
    const h = await makeHarness({
      config: {
        mcp_rate_ipv6_prefix_ceiling_multiplier: 2, // per-(client,/48) requests: 4 * 2 = 8
        mcp_rate_token_failures_per_15min: 1000,
        mcp_rate_token_failures_per_15min_ip: 1000,
        mcp_rate_token_per_min_client: 4,
        mcp_rate_token_per_min_ip: 1000,
      },
    });
    const clientId = await registerClient(h);
    let served = 0;
    for (let sub = 0; sub < 12; sub++) {
      const res = await h.form('/oauth/token', refresh(clientId, 'mcr_bogus'), {
        ip: `2001:db8:abcd:${sub}::1`,
      });
      served += res.status === 429 ? 0 : 1;
    }
    expect(served).toBe(8);
  });

  it('spoofed leftmost X-Forwarded-For entries do not change the bucket', async () => {
    const h = await makeHarness({
      config: { mcp_rate_token_per_min_client: 1000, mcp_rate_token_per_min_ip: 2 },
    });
    const clientId = await registerClient(h);
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await h.form('/oauth/token', refresh(clientId, 'mcr_x'), {
        headers: { 'x-forwarded-for': `10.0.0.${i}, 198.51.100.77` },
      });
      statuses.push(res.status);
    }
    expect(statuses).toEqual([400, 400, 429, 429]);
  });

  it('answers server errors with an opaque 500 and no request data', async () => {
    const h = await makeHarness();
    const clientId = await registerClient(h);
    h.deps.db = {
      oAuthClient: {
        findUnique: () => Promise.reject(new Error('db down: secret-code-123')),
      },
    } as never;
    const res = await h.form('/oauth/token', {
      client_id: clientId,
      code: 'secret-code-123',
      code_verifier: VERIFIER,
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT,
    });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).toContain('server_error');
    expect(text).not.toContain('secret-code-123');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});

describe('POST /oauth/revoke', () => {
  it('revoking a refresh token revokes its family, and always answers 200', async () => {
    const h = await makeHarness();
    const clientId = await registerClient(h);
    const t = await firstTokens(h, clientId);

    const res = await h.form('/oauth/revoke', {
      client_id: clientId,
      token: t.refresh_token,
      token_type_hint: 'refresh_token',
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const after = await h.form('/oauth/token', refresh(clientId, t.refresh_token));
    expect(((await after.json()) as { error: string }).error).toBe('invalid_grant');

    const again = await h.form('/oauth/revoke', { client_id: clientId, token: t.refresh_token });
    expect(again.status).toBe(200);
    const garbage = await h.form('/oauth/revoke', { client_id: clientId, token: 'nonsense' });
    expect(garbage.status).toBe(200);
  });

  it('revoking an access token revokes only that jti', async () => {
    const h = await makeHarness();
    const clientId = await registerClient(h);
    const t = await firstTokens(h, clientId);
    const res = await h.form('/oauth/revoke', {
      client_id: clientId,
      token: t.access_token,
      token_type_hint: 'access_token',
    });
    expect(res.status).toBe(200);
    const accessRows = h.db.rows('oAuthToken').filter((r) => r.kind === 'ACCESS');
    expect(accessRows.filter((r) => r.revokedAt)).toHaveLength(1);
    // The family still refreshes.
    expect((await h.form('/oauth/token', refresh(clientId, t.refresh_token))).status).toBe(200);
  });

  it('ignores a token that belongs to a different client but still answers 200', async () => {
    const h = await makeHarness();
    const a = await registerClient(h);
    const b = await registerClient(h);
    const t = await firstTokens(h, a);
    const res = await h.form('/oauth/revoke', { client_id: b, token: t.refresh_token });
    expect(res.status).toBe(200);
    expect((await h.form('/oauth/token', refresh(a, t.refresh_token))).status).toBe(200);
  });

  it('rejects malformed requests with invalid_request', async () => {
    const h = await makeHarness();
    const clientId = await registerClient(h);
    const noToken = await h.form('/oauth/revoke', { client_id: clientId });
    expect(noToken.status).toBe(400);
    const json = await h.req('/oauth/revoke', {
      body: '{}',
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });
    expect(json.status).toBe(400);
  });
});
