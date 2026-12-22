import { describe, expect, it } from 'vitest';

import { authorizeQuery, makeHarness, REDIRECT, RESOURCE, registerClient, WEB } from './harness';

const json = (body: unknown) => ({
  body: typeof body === 'string' ? body : JSON.stringify(body),
  headers: { 'content-type': 'application/json' },
  method: 'POST',
});

describe('POST /oauth/register', () => {
  it('registers a public client and returns RFC 7591 metadata, no-store', async () => {
    const h = await makeHarness();
    const res = await h.req(
      '/oauth/register',
      json({ client_name: 'My Agent', redirect_uris: [REDIRECT] }),
    );
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.client_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.token_endpoint_auth_method).toBe('none');
    expect(body.client_secret).toBeUndefined();
    expect(body.redirect_uris).toEqual([REDIRECT]);
    expect(h.db.rows('oAuthClient')).toHaveLength(1);
    expect(h.db.rows('oAuthClient')[0]?.registrationIp).toBe('203.0.113.7');
  });

  it('rejects confidential clients and bad redirect URIs with RFC 7591 errors', async () => {
    const h = await makeHarness();
    const secret = await h.req(
      '/oauth/register',
      json({ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'client_secret_basic' }),
    );
    expect(secret.status).toBe(400);
    expect(((await secret.json()) as { error: string }).error).toBe('invalid_client_metadata');

    for (const uri of ['http://evil.example/cb', 'javascript:alert(1)', 'https://localhost/cb']) {
      const res = await h.req('/oauth/register', json({ redirect_uris: [uri] }));
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('invalid_redirect_uri');
    }
    expect(h.db.rows('oAuthClient')).toHaveLength(0);
  });

  it('rejects non-JSON content types, invalid JSON and oversized bodies', async () => {
    const h = await makeHarness();
    const wrongType = await h.req('/oauth/register', {
      body: 'a=b',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    });
    expect(wrongType.status).toBe(400);
    const bad = await h.req('/oauth/register', json('{nope'));
    expect(bad.status).toBe(400);
    const big = await h.req(
      '/oauth/register',
      json({ client_name: 'x'.repeat(40_000), redirect_uris: [REDIRECT] }),
    );
    expect(big.status).toBe(413);
    expect(h.db.rows('oAuthClient')).toHaveLength(0);
  });

  it('bounds a chunked body without a Content-Length', async () => {
    const h = await makeHarness();
    const chunk = new TextEncoder().encode('x'.repeat(8 * 1024));
    const stream = new ReadableStream({
      pull(controller) {
        controller.enqueue(chunk);
      },
    });
    const res = await h.app.request('/oauth/register', {
      body: stream,
      duplex: 'half',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7' },
      method: 'POST',
    } as RequestInit);
    expect(res.status).toBe(413);
  });

  it('rate limits per IP (10/hour) without affecting another IP', async () => {
    const h = await makeHarness();
    const ok = json({ redirect_uris: [REDIRECT] });
    for (let i = 0; i < 10; i++) {
      expect((await h.req('/oauth/register', { ...ok, ip: '198.51.100.1' })).status).toBe(201);
    }
    const limited = await h.req('/oauth/register', { ...ok, ip: '198.51.100.1' });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await h.req('/oauth/register', { ...ok, ip: '198.51.100.2' })).status).toBe(201);
  });

  it('budgets IPv6 per /64 with a larger /48 ceiling on register', async () => {
    const h = await makeHarness({ config: { mcp_rate_ipv6_prefix_ceiling_multiplier: 3 } });
    const ok = json({ redirect_uris: [REDIRECT] });
    const reg = (ip: string) => h.req('/oauth/register', { ...ok, ip });
    // One /64 gets its own 10/hour; the next /64 of the same /48 is not affected by it.
    for (let i = 0; i < 10; i++) {
      expect((await reg('2001:db8:abcd:1::1')).status).toBe(201);
    }
    expect((await reg('2001:db8:abcd:1::2')).status).toBe(429); // same /64, other host
    for (let i = 0; i < 10; i++) {
      expect((await reg('2001:db8:abcd:2::1')).status).toBe(201);
    }
    for (let i = 0; i < 10; i++) {
      expect((await reg('2001:db8:abcd:3::1')).status).toBe(201);
    }
    // 30 = 3 x 10 spent: rotating to a fresh /64 in the same /48 is now refused.
    const ceiling = await reg('2001:db8:abcd:4::1');
    expect(ceiling.status).toBe(429);
    expect(Number(ceiling.headers.get('retry-after'))).toBeGreaterThan(0);
    // A different /48 and an IPv4-mapped client are unaffected.
    expect((await reg('2001:db8:abce:1::1')).status).toBe(201);
    expect((await reg('::ffff:198.51.100.9')).status).toBe(201);
  });

  it('honours MCP_ALLOWED_ORIGINS for CORS', async () => {
    const h = await makeHarness();
    const allowed = await h.req('/oauth/register', {
      ...json({ redirect_uris: [REDIRECT] }),
      headers: { 'content-type': 'application/json', origin: 'https://inspector.example.com' },
    });
    expect(allowed.headers.get('access-control-allow-origin')).toBe(
      'https://inspector.example.com',
    );
    const denied = await h.req('/oauth/register', {
      ...json({ redirect_uris: [REDIRECT] }),
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    });
    expect(denied.headers.get('access-control-allow-origin')).toBeNull();
    const pre = await h.req('/oauth/register', {
      headers: { origin: 'https://evil.example' },
      method: 'OPTIONS',
    });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBeNull();
    const preOk = await h.req('/oauth/register', {
      headers: { origin: 'https://inspector.example.com' },
      method: 'OPTIONS',
    });
    expect(preOk.headers.get('access-control-allow-origin')).toBe('https://inspector.example.com');
  });
});

describe('GET /oauth/authorize', () => {
  it('stores the request and redirects to the WEB consent page only', async () => {
    const h = await makeHarness();
    const clientId = await registerClient(h);
    const res = await h.req(`/oauth/authorize?${await authorizeQuery(clientId)}`);
    expect(res.status).toBe(302);
    const location = res.headers.get('location') as string;
    expect(location.startsWith(`${WEB}/oauth/consent?request=`)).toBe(true);
    const id = new URL(location).searchParams.get('request');
    const row = h.db.one('oAuthAuthorizationRequest');
    expect(row.id).toBe(id);
    expect(row.resource).toBe(RESOURCE);
    // The consent nonce is never put in the URL.
    expect(location).not.toContain(row.consentNonce as string);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('never redirects for an unknown client or unregistered redirect_uri (open redirect)', async () => {
    const h = await makeHarness();
    const clientId = await registerClient(h);

    const unknown = await h.req(
      `/oauth/authorize?${await authorizeQuery('00000000-0000-4000-8000-000000000000')}`,
    );
    expect(unknown.status).toBe(400);
    expect(unknown.headers.get('location')).toBeNull();
    expect(unknown.headers.get('content-type')).toContain('text/html');

    for (const redirect_uri of [
      'https://evil.example/callback',
      `${REDIRECT}/extra`,
      `${REDIRECT}.evil.example`,
      'https://app.example.com@evil.example/callback',
    ]) {
      const res = await h.req(
        `/oauth/authorize?${await authorizeQuery(clientId, { redirect_uri })}`,
      );
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    }
    expect(h.db.rows('oAuthAuthorizationRequest')).toHaveLength(0);
  });

  it('error page does not reflect client-supplied text', async () => {
    const h = await makeHarness();
    const clientId = await registerClient(h);
    const marker = '<script>alert(1)</script>';
    const res = await h.req(
      `/oauth/authorize?${await authorizeQuery(clientId, { redirect_uri: `https://x.example/${marker}` })}`,
    );
    const text = await res.text();
    expect(text).not.toContain('<script>alert');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
  });

  it('redirects protocol errors to the trusted redirect_uri with state and iss', async () => {
    const h = await makeHarness();
    const clientId = await registerClient(h);
    const res = await h.req(
      `/oauth/authorize?${await authorizeQuery(clientId, { code_challenge_method: 'plain' })}`,
    );
    expect(res.status).toBe(302);
    const u = new URL(res.headers.get('location') as string);
    expect(`${u.origin}${u.pathname}`).toBe(REDIRECT);
    expect(u.searchParams.get('error')).toBe('invalid_request');
    expect(u.searchParams.get('state')).toBe('xyz');
    expect(u.searchParams.get('iss')).toBe('https://mcp.example.com');
  });

  it('requires the canonical resource (invalid_target) and S256 PKCE', async () => {
    const h = await makeHarness();
    const clientId = await registerClient(h);
    const badResource = await h.req(
      `/oauth/authorize?${await authorizeQuery(clientId, { resource: 'https://evil.example/mcp' })}`,
    );
    expect(new URL(badResource.headers.get('location') as string).searchParams.get('error')).toBe(
      'invalid_target',
    );
    const noChallenge = await h.req(
      `/oauth/authorize?${await authorizeQuery(clientId, { code_challenge: undefined })}`,
    );
    expect(new URL(noChallenge.headers.get('location') as string).searchParams.get('error')).toBe(
      'invalid_request',
    );
  });

  it('rejects duplicate client_id parameters without redirecting', async () => {
    const h = await makeHarness();
    const clientId = await registerClient(h);
    const qs = `${await authorizeQuery(clientId)}&client_id=${clientId}`;
    const res = await h.req(`/oauth/authorize?${qs}`);
    expect(res.status).toBe(400);
    expect(res.headers.get('location')).toBeNull();
  });

  it('does not accept POST', async () => {
    const h = await makeHarness();
    const res = await h.req('/oauth/authorize', { method: 'POST' });
    expect(res.status).toBe(404);
  });

  it('rate limits per IP (60/min) and returns Retry-After', async () => {
    const h = await makeHarness({ config: { mcp_rate_authorize_per_min_ip: 3 } });
    const q = await authorizeQuery('00000000-0000-4000-8000-000000000000');
    for (let i = 0; i < 3; i++) {
      expect((await h.req(`/oauth/authorize?${q}`, { ip: '198.51.100.9' })).status).toBe(400);
    }
    const limited = await h.req(`/oauth/authorize?${q}`, { ip: '198.51.100.9' });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBeTruthy();
    expect((await h.req(`/oauth/authorize?${q}`, { ip: '198.51.100.10' })).status).toBe(400);
  });
});
