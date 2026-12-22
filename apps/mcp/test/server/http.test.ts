import { beforeEach, describe, expect, it } from 'vitest';

import { resetLastUsedThrottle } from '../../src/auth';
import { createMcpRoutes, resetMcpConfiguration } from '../../src/server';
import { ISSUER, makeKeyPair } from '../oauth/harness';
import {
  CLIENT_1,
  CLIENT_2,
  makeMcpHarness,
  ORIGIN_OK,
  readRpc,
  resultOf,
  USER_A,
  USER_B,
} from './harness';
import { allTestTools } from './tools';

const PRM = `${ISSUER}/.well-known/oauth-protected-resource/mcp`;

async function setup(opts: Parameters<typeof makeMcpHarness>[0] = {}) {
  const h = await makeMcpHarness(opts);
  for (const t of allTestTools()) {
    h.registry.register(t);
  }
  return h;
}

beforeEach(() => {
  resetLastUsedThrottle();
  resetMcpConfiguration();
});

describe('bearer authentication', () => {
  it('401s a missing token with the resource_metadata challenge', async () => {
    const h = await setup();
    const res = await h.post({ id: 1, jsonrpc: '2.0', method: 'tools/list' });
    expect(res.status).toBe(401);
    const challenge = res.headers.get('www-authenticate') ?? '';
    expect(challenge).toContain('Bearer ');
    expect(challenge).toContain(`resource_metadata="${PRM}"`);
    // No scope: a client asks for `scopes_supported`, and the person picks on the consent page.
    expect(challenge).not.toContain('scope=');
    // No token presented: not an invalid_token error (RFC 6750 section 3.1).
    expect(challenge).not.toContain('invalid_token');
  });

  it('401s a malformed Authorization header', async () => {
    const h = await setup();
    const res = await h.post({}, { headers: { Authorization: 'Basic abc' } });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });

  it('401s garbage and tokens signed by another key', async () => {
    const h = await setup();
    expect((await h.post({}, { token: 'not.a.jwt' })).status).toBe(401);
    const other = await makeKeyPair();
    const forged = await h.mint({ keyPair: other });
    const res = await h.post({}, { token: forged.token });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });

  it('does not accept the token from a query string or cookie', async () => {
    const h = await setup();
    const t = await h.mint();
    const viaQuery = await h.app.request(`/mcp?access_token=${t.token}`, {
      body: '{}',
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
      },
      method: 'POST',
    });
    expect(viaQuery.status).toBe(401);
    const viaCookie = await h.post({}, { headers: { Cookie: `cc_access=${t.token}` } });
    expect(viaCookie.status).toBe(401);
  });

  it('rejects an expired token', async () => {
    const h = await setup();
    const t = await h.mint({ ttlSeconds: 60 });
    h.clock.now = new Date(h.clock.now.getTime() + 10 * 60_000);
    expect((await h.init(t.token)).res.status).toBe(401);
  });

  it('rejects a revoked jti, a revoked family and a deactivated user at once, with no cache', async () => {
    const h = await setup();
    const t = await h.mint();
    expect((await h.init(t.token)).res.status).toBe(200);

    h.db.one('oAuthToken', (r) => r.id === t.jti).revokedAt = new Date();
    expect((await h.init(t.token)).res.status).toBe(401);

    const f = await h.mint({ familyId: 'fam-x' });
    expect((await h.init(f.token)).res.status).toBe(200);
    h.db.rows('oAuthToken').push({
      clientId: CLIENT_1,
      familyId: 'fam-x',
      id: 'refresh-row',
      kind: 'REFRESH',
      revokedAt: new Date(),
      revokedReason: 'revoked',
      userId: USER_A,
    });
    expect((await h.init(f.token)).res.status).toBe(401);

    const g = await h.mint();
    expect((await h.init(g.token)).res.status).toBe(200);
    h.db.one('user', (r) => r.id === USER_A).deactivatedAt = new Date();
    expect((await h.init(g.token)).res.status).toBe(401);
  });

  it('rejects a token whose audience is another resource, or whose issuer differs', async () => {
    const h = await setup();
    const wrongAud = await h.mint({ aud: 'https://mcp.example.com/other' });
    expect((await h.init(wrongAud.token)).res.status).toBe(401);
    const wrongIss = await h.mint({ iss: 'https://evil.example.com' });
    expect((await h.init(wrongIss.token)).res.status).toBe(401);
  });

  it('rejects a validly signed token that has no database row', async () => {
    const h = await setup();
    const t = await h.mint({ row: false });
    expect((await h.init(t.token)).res.status).toBe(401);
  });

  it('answers 503 (not 401) when the database is down, so clients keep their credentials', async () => {
    const h = await setup();
    const t = await h.mint();
    const err = Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
    Object.defineProperty(h.db, 'oAuthToken', {
      configurable: true,
      get: () => ({
        findUnique: async () => {
          throw err;
        },
      }),
    });
    const res = await h.init(t.token);
    expect(res.res.status).toBe(503);
    expect(res.res.headers.get('retry-after')).toBeTruthy();
  });

  it('spends the per-IP unauthenticated budget only on failures, then 429s with Retry-After', async () => {
    const h = await setup({ config: { mcp_rate_unauth_mcp_per_min_ip: 3 } });
    const good = await h.mint();
    for (let i = 0; i < 10; i++) {
      expect((await h.init(good.token, { ip: '198.51.100.9' })).res.status).toBe(200);
    }
    for (let i = 0; i < 3; i++) {
      expect((await h.post({}, { ip: '198.51.100.9' })).status).toBe(401);
    }
    const blocked = await h.post({}, { ip: '198.51.100.9' });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    // Another address is unaffected.
    expect((await h.post({}, { ip: '198.51.100.10' })).status).toBe(401);
  });

  it('sets last_used_at synchronously on the first use of an access row', async () => {
    const h = await setup();
    const t = await h.mint();
    expect(h.db.one('oAuthToken', (r) => r.id === t.jti).lastUsedAt).toBeNull();
    await h.init(t.token);
    expect(h.db.one('oAuthToken', (r) => r.id === t.jti).lastUsedAt).toEqual(h.clock.now);
  });
});

describe('Origin and method checks', () => {
  it('rejects a browser Origin outside the allow-list, before authentication', async () => {
    const h = await setup();
    const t = await h.mint();
    const res = await h.post(
      {},
      { headers: { Origin: 'https://evil.example.com' }, token: t.token },
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden_origin' });
  });

  it('rejects the literal "null" Origin', async () => {
    const h = await setup();
    const res = await h.post({}, { headers: { Origin: 'null' } });
    expect(res.status).toBe(403);
  });

  it('allows a listed Origin and the public origin, and reflects CORS only for them', async () => {
    const h = await setup();
    const t = await h.mint();
    const ok = await h.init(t.token, { headers: { Origin: ORIGIN_OK } });
    expect(ok.res.status).toBe(200);
    expect(ok.res.headers.get('access-control-allow-origin')).toBe(ORIGIN_OK);
    expect(ok.res.headers.get('access-control-expose-headers')).toContain('Mcp-Session-Id');
    const self = await h.init(t.token, { headers: { Origin: ISSUER } });
    expect(self.res.status).toBe(200);
    // No Origin (native/CLI clients): served, no CORS headers.
    const none = await h.init(t.token);
    expect(none.res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('answers CORS preflight only for allowed origins', async () => {
    const h = await setup();
    const ok = await h.request('/mcp', { headers: { Origin: ORIGIN_OK }, method: 'OPTIONS' });
    expect(ok.status).toBe(204);
    expect(ok.headers.get('access-control-allow-headers')).toContain('Mcp-Session-Id');
    const bad = await h.request('/mcp', {
      headers: { Origin: 'https://evil.example.com' },
      method: 'OPTIONS',
    });
    expect(bad.status).toBe(403);
  });

  it('405s other methods', async () => {
    const h = await setup();
    const res = await h.request('/mcp', { method: 'PUT' });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toContain('POST');
  });

  it('503s when the server was never configured', async () => {
    const { Hono } = await import('hono');
    const { resolveConfiguredDeps } = await import('../../src/server/deps');
    const app = new Hono();
    app.route('/', createMcpRoutes(resolveConfiguredDeps));
    const res = await app.request('/mcp', { method: 'POST' });
    expect(res.status).toBe(503);
  });
});

describe('protocol and framing', () => {
  it('initializes, returns an unguessable session id and the negotiated version', async () => {
    const h = await setup();
    const t = await h.mint();
    const { res, sessionId } = await h.init(t.token);
    expect(res.status).toBe(200);
    expect(sessionId.length).toBeGreaterThanOrEqual(43);
    expect(/^[A-Za-z0-9_-]+$/.test(sessionId)).toBe(true);
    const second = await h.init(t.token);
    expect(second.sessionId).not.toBe(sessionId);
    expect(h.sessions.size).toBe(2);
  });

  it('negotiates down to our latest when the client asks for an unsupported version', async () => {
    const h = await setup();
    const t = await h.mint();
    const res = await h.post(
      {
        id: 1,
        jsonrpc: '2.0',
        method: 'initialize',
        params: {
          capabilities: {},
          clientInfo: { name: 'old', version: '1' },
          protocolVersion: '2024-11-05',
        },
      },
      { token: t.token },
    );
    const rpc = await readRpc(res);
    expect(resultOf<{ protocolVersion: string }>(rpc).protocolVersion).toBe('2025-11-25');
  });

  it('accepts 2025-06-18 as requested', async () => {
    const h = await setup();
    const t = await h.mint();
    const res = await h.post(
      {
        id: 1,
        jsonrpc: '2.0',
        method: 'initialize',
        params: {
          capabilities: {},
          clientInfo: { name: 'c', version: '1' },
          protocolVersion: '2025-06-18',
        },
      },
      { token: t.token },
    );
    expect(resultOf<{ protocolVersion: string }>(await readRpc(res)).protocolVersion).toBe(
      '2025-06-18',
    );
  });

  it('400s an unsupported MCP-Protocol-Version header after initialize', async () => {
    const h = await setup();
    const t = await h.mint();
    const { sessionId } = await h.init(t.token);
    const res = await h.post(
      { id: 3, jsonrpc: '2.0', method: 'tools/list', params: {} },
      { headers: { 'MCP-Protocol-Version': '2024-11-05' }, sessionId, token: t.token },
    );
    expect(res.status).toBe(400);
    const ok = await h.post(
      { id: 3, jsonrpc: '2.0', method: 'tools/list', params: {} },
      { headers: { 'MCP-Protocol-Version': '2025-11-25' }, sessionId, token: t.token },
    );
    expect(ok.status).toBe(200);
  });

  it('rejects JSON-RPC batches (one HTTP request = one call)', async () => {
    const h = await setup();
    const t = await h.mint();
    const { sessionId } = await h.init(t.token);
    const res = await h.post([{ id: 1, jsonrpc: '2.0', method: 'tools/list' }], {
      sessionId,
      token: t.token,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32600);
  });

  it('rejects invalid JSON and oversized bodies', async () => {
    const h = await setup();
    const t = await h.mint();
    const bad = await h.post(null, { raw: '{nope', token: t.token });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: number } }).error.code).toBe(-32700);
    const big = await h.post(null, {
      raw: JSON.stringify({ x: 'a'.repeat(1_100_000) }),
      token: t.token,
    });
    expect(big.status).toBe(413);
  });

  it('requires a session id after initialize and 404s unknown ones', async () => {
    const h = await setup();
    const t = await h.mint();
    await h.init(t.token);
    const missing = await h.post(
      { id: 3, jsonrpc: '2.0', method: 'tools/list' },
      { token: t.token },
    );
    expect(missing.status).toBe(400);
    const unknown = await h.post(
      { id: 3, jsonrpc: '2.0', method: 'tools/list' },
      { sessionId: 'nope', token: t.token },
    );
    expect(unknown.status).toBe(404);
  });

  it('refuses initialize that carries an existing session id', async () => {
    const h = await setup();
    const t = await h.mint();
    const { sessionId } = await h.init(t.token);
    const res = await h.init(t.token, { sessionId });
    expect(res.res.status).toBe(400);
  });
});

describe('session binding to (user, client, token family)', () => {
  it('rejects another user using the session id, and leaves the session intact', async () => {
    const h = await setup();
    const a = await h.mint({ userId: USER_A });
    const b = await h.mint({ userId: USER_B });
    const { sessionId } = await h.init(a.token);

    const stolen = await h.list(b.token, sessionId);
    expect(stolen.status).toBe(404);
    expect(h.logs.some((l) => l.msg === 'mcp.session_binding_mismatch')).toBe(true);

    // The victim's session still works, and a second probe by the attacker changed nothing.
    expect((await h.list(b.token, sessionId)).status).toBe(404);
    expect((await h.list(a.token, sessionId)).status).toBe(200);
    expect(h.sessions.size).toBe(1);
  });

  it('rejects a DELETE by another principal and does not end the session', async () => {
    const h = await setup();
    const a = await h.mint({ userId: USER_A });
    const b = await h.mint({ userId: USER_B });
    const { sessionId } = await h.init(a.token);
    const del = await h.request('/mcp', {
      headers: { Authorization: `Bearer ${b.token}`, 'Mcp-Session-Id': sessionId },
      method: 'DELETE',
    });
    expect(del.status).toBe(404);
    expect((await h.list(a.token, sessionId)).status).toBe(200);
  });

  it('is also bound to the client and the token family of the same user', async () => {
    const h = await setup();
    const first = await h.mint({ clientId: CLIENT_1, familyId: 'fam-1' });
    const otherClient = await h.mint({ clientId: CLIENT_2, familyId: 'fam-1' });
    const otherFamily = await h.mint({ clientId: CLIENT_1, familyId: 'fam-2' });
    const { sessionId } = await h.init(first.token);
    expect((await h.list(otherClient.token, sessionId)).status).toBe(404);
    expect((await h.list(otherFamily.token, sessionId)).status).toBe(404);
    // A refreshed token of the same family (new jti) keeps the session.
    const refreshed = await h.mint({ clientId: CLIENT_1, familyId: 'fam-1' });
    expect((await h.list(refreshed.token, sessionId)).status).toBe(200);
  });

  it('lets the owner end the session with DELETE, after which the id is 404', async () => {
    const h = await setup();
    const a = await h.mint();
    const { sessionId } = await h.init(a.token);
    const del = await h.request('/mcp', {
      headers: { Authorization: `Bearer ${a.token}`, 'Mcp-Session-Id': sessionId },
      method: 'DELETE',
    });
    expect(del.status).toBe(200);
    expect(h.sessions.size).toBe(0);
    expect((await h.list(a.token, sessionId)).status).toBe(404);
  });

  it('still verifies the bearer on every request of an existing session', async () => {
    const h = await setup();
    const a = await h.mint();
    const { sessionId } = await h.init(a.token);
    h.db.one('oAuthToken', (r) => r.id === a.jti).revokedAt = new Date();
    expect((await h.list(a.token, sessionId)).status).toBe(401);
  });

  it('caps sessions per user by closing the least recently used', async () => {
    const h = await setup({ sessionOpts: { maxPerUser: 2 } });
    const a = await h.mint();
    const s1 = await h.init(a.token);
    h.clock.now = new Date(h.clock.now.getTime() + 1000);
    const s2 = await h.init(a.token);
    h.clock.now = new Date(h.clock.now.getTime() + 1000);
    const s3 = await h.init(a.token);
    await new Promise((r) => setTimeout(r, 10));
    expect(h.sessions.size).toBe(2);
    expect(h.sessions.get(s1.sessionId)).toBeUndefined();
    expect(h.sessions.get(s2.sessionId)).toBeDefined();
    expect(h.sessions.get(s3.sessionId)).toBeDefined();
  });

  it("caps sessions per (user, client): a rogue client cannot evict another client's session (review F12)", async () => {
    const h = await setup({ sessionOpts: { maxPerUser: 2 } });
    const other = await h.mint({ clientId: CLIENT_2 });
    const keep = await h.init(other.token);
    const a = await h.mint({ clientId: CLIENT_1 });
    for (let i = 0; i < 4; i++) {
      h.clock.now = new Date(h.clock.now.getTime() + 1000);
      await h.init(a.token);
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(h.sessions.get(keep.sessionId)).toBeDefined();
  });

  it('evicts sessions idle past the window', async () => {
    const h = await setup({ sessionOpts: { idleMs: 60_000 } });
    const a = await h.mint({ ttlSeconds: 7200 });
    const { sessionId } = await h.init(a.token);
    h.clock.now = new Date(h.clock.now.getTime() + 120_000);
    expect(await h.sessions.sweep()).toBe(1);
    expect((await h.list(a.token, sessionId)).status).toBe(404);
  });
});
