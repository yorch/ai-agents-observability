// OAuth 2.1 flow at the mcp boundary: DCR -> authorize -> (web consent, simulated through
// packages/oauth) -> token -> USE AT /mcp -> refresh rotation -> reuse -> revoke -> use again.
// The OAuth routes and the MCP routes share ONE database, key pair, limiter and clock, so a
// token minted by /oauth/token is exactly what /mcp verifies.

import { Writable } from 'node:stream';

import { approveAuthorizationRequest, sha256Base64Url } from '@ai-agents-observability/oauth';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';

import { resetLastUsedThrottle } from '../../src/auth';
import { createLogger } from '../../src/lib/logger';
import { createMcpRoutes, type McpDeps, SessionStore } from '../../src/server';
import { ToolRegistry } from '../../src/tools/registry';
import {
  type Harness,
  ISSUER,
  makeHarness,
  REDIRECT,
  RESOURCE,
  registerClient,
  USER_ID,
  VERIFIER,
  WEB,
} from '../oauth/harness';
import { ACCEPT, baseConfig as mcpBaseConfig, type RpcResult, readRpc } from '../server/harness';
import { makeProbe, realTools, sample, stubTool } from './fixtures';

type Stack = Harness & {
  app: Hono;
  logs: Record<string, unknown>[];
  mcp: (
    token: string | undefined,
    body: unknown,
    opts?: { sessionId?: string; ip?: string },
  ) => Promise<Response>;
  mcpInit: (token: string) => Promise<{ res: Response; sessionId: string }>;
  callTool: (token: string, sessionId: string, name: string, args?: unknown) => Promise<RpcResult>;
  newClient: (body?: Record<string, unknown>) => Promise<string>;
  /** authorize + simulated web consent. */
  consent: (
    clientId: string,
    over?: {
      scope?: string;
      granted?: string[];
      redirect?: string;
      verifier?: string;
      user?: string;
    },
  ) => Promise<{ code: string; requestId: string; location: string; verifier: string }>;
  tokenReq: (fields: Record<string, string>, opts?: { ip?: string }) => Promise<Response>;
  tokens: (clientId: string, over?: Parameters<Stack['consent']>[1]) => Promise<Tokens>;
  refresh: (
    clientId: string,
    refreshToken: string,
    extra?: Record<string, string>,
  ) => Promise<Response>;
  setUser: (patch: Record<string, unknown>) => void;
};
type Tokens = {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  scope: string;
};

async function stack(opts: { githubOrg?: boolean } = {}): Promise<Stack> {
  resetLastUsedThrottle();
  const o = await makeHarness(opts.githubOrg ? { config: { github_allowed_org: 'acme' } } : {});
  const logs: Record<string, unknown>[] = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      for (const line of String(chunk).split('\n')) {
        if (line.trim()) {
          logs.push(JSON.parse(line));
        }
      }
      cb();
    },
  });
  const logger = createLogger({ destination: sink, level: 'debug' });
  (o.deps as { logger: unknown }).logger = logger;

  const probe = makeProbe();
  probe.readOutput = (meta) => sample(meta.output);
  const registry = new ToolRegistry();
  for (const real of await realTools()) {
    if (['me_get_profile', 'me_update_profile', 'org_get_overview'].includes(real.meta.name)) {
      registry.register(stubTool(real, probe, { dropAccess: true }));
    }
  }
  (o.db as unknown as { $queryRaw: unknown }).$queryRaw = async (_s: unknown, id: string) => {
    const u = o.db.rows('user').find((r) => r.id === id);
    return u ? [{ deactivated_at: u.deactivatedAt ?? null, org_role: u.orgRole }] : [];
  };
  const mcpDeps: McpDeps = {
    allRunsDb: () => o.db as never,
    config: mcpBaseConfig({ github_allowed_org: opts.githubOrg ? 'acme' : undefined }),
    db: o.db as never,
    limiter: o.limiter,
    logger,
    now: () => o.clock.now,
    publicKeys: o.deps.publicKeys,
    registry,
  };
  const app = new Hono();
  app.route('/', o.app);
  app.route(
    '/',
    createMcpRoutes(async () => mcpDeps, {
      sessions: new SessionStore({ now: () => o.clock.now.getTime() }),
    }),
  );

  const mcp: Stack['mcp'] = (token, body, over = {}) =>
    Promise.resolve(
      app.request('/mcp', {
        body: JSON.stringify(body),
        headers: {
          Accept: ACCEPT,
          'Content-Type': 'application/json',
          'X-Forwarded-For': over.ip ?? '203.0.113.7',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(over.sessionId ? { 'Mcp-Session-Id': over.sessionId } : {}),
        },
        method: 'POST',
      }),
    );
  const mcpInit: Stack['mcpInit'] = async (token) => {
    const res = await mcp(token, {
      id: 1,
      jsonrpc: '2.0',
      method: 'initialize',
      params: {
        capabilities: {},
        clientInfo: { name: 't', version: '1' },
        protocolVersion: '2025-11-25',
      },
    });
    const sessionId = res.headers.get('mcp-session-id') ?? '';
    await res.clone().text();
    return { res, sessionId };
  };
  const self: Stack = {
    ...o,
    app,
    callTool: async (token, sessionId, name, args = {}) =>
      readRpc(
        await mcp(
          token,
          { id: 2, jsonrpc: '2.0', method: 'tools/call', params: { arguments: args, name } },
          { sessionId },
        ),
      ),
    consent: async (clientId, over = {}) => {
      const verifier = over.verifier ?? VERIFIER;
      const qs = new URLSearchParams({
        client_id: clientId,
        code_challenge: await sha256Base64Url(verifier),
        code_challenge_method: 'S256',
        redirect_uri: over.redirect ?? REDIRECT,
        resource: RESOURCE,
        response_type: 'code',
        scope: over.scope ?? 'me:read',
        state: 'st-1',
      });
      const res = await o.req(`/oauth/authorize?${qs}`);
      if (res.status !== 302) {
        throw new Error(`authorize failed ${res.status} ${await res.text()}`);
      }
      const location = res.headers.get('location') as string;
      const requestId = new URL(location).searchParams.get('request') as string;
      const row = o.db.one('oAuthAuthorizationRequest', (r) => r.id === requestId);
      const approved = await approveAuthorizationRequest(o.db.asDb(), {
        consentNonce: row.consentNonce as string,
        grantedScopes: (over.granted ?? (over.scope ?? 'me:read').split(' ')) as never,
        issuer: ISSUER,
        now: o.clock.now,
        requestId,
        userId: over.user ?? USER_ID,
      });
      const code = new URL(approved.redirectUrl).searchParams.get('code') as string;
      return { code, location: approved.redirectUrl, requestId, verifier };
    },
    logs,
    mcp,
    mcpInit,
    newClient: (body = {}) => registerClient(o, body),
    refresh: (clientId, refreshToken, extra = {}) =>
      o.form('/oauth/token', {
        client_id: clientId,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        ...extra,
      }),
    setUser: (patch) =>
      Object.assign(
        o.db.one('user', (r) => r.id === USER_ID),
        patch,
      ),
    tokenReq: (fields, opts = {}) => o.form('/oauth/token', fields, opts),
    tokens: async (clientId, over) => {
      const c = await self.consent(clientId, over);
      const res = await o.form('/oauth/token', {
        client_id: clientId,
        code: c.code,
        code_verifier: c.verifier,
        grant_type: 'authorization_code',
        redirect_uri: over?.redirect ?? REDIRECT,
        resource: RESOURCE,
      });
      if (res.status !== 200) {
        throw new Error(`token failed ${res.status} ${await res.text()}`);
      }
      return (await res.json()) as Tokens;
    },
  };
  return self;
}

const err = async (res: Response) => ((await res.json()) as { error: string }).error;
const rpc = (id: number, method: string, params: unknown = {}) => ({
  id,
  jsonrpc: '2.0',
  method,
  params,
});

/** Does `token` open a session at /mcp, and does a tools/list on it work. */
async function accepted(s: Stack, token: string): Promise<boolean> {
  const { res, sessionId } = await s.mcpInit(token);
  if (res.status !== 200) {
    return false;
  }
  return (await s.mcp(token, rpc(3, 'tools/list'), { sessionId })).status === 200;
}

let s: Stack;
beforeEach(async () => {
  s = await stack();
});

// ── the whole flow ───────────────────────────────────────────────────────────

describe('register -> authorize -> consent -> token -> /mcp -> refresh -> revoke', () => {
  it('runs end to end with nothing secret in any URL and every credential rejected after revocation', async () => {
    // 1. Dynamic client registration (public client, S256 + refresh).
    const reg = await s.req('/oauth/register', {
      body: JSON.stringify({
        client_name: 'Flow Test',
        grant_types: ['authorization_code', 'refresh_token'],
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: 'none',
      }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });
    expect(reg.status).toBe(201);
    expect(reg.headers.get('cache-control')).toBe('no-store');
    const meta = (await reg.json()) as Record<string, unknown>;
    expect(meta.client_secret).toBeUndefined();
    const clientId = meta.client_id as string;

    // 2. Authorize: the browser is sent to the WEB consent page with only a request id.
    const challenge = await sha256Base64Url(VERIFIER);
    const qs = new URLSearchParams({
      client_id: clientId,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      redirect_uri: REDIRECT,
      resource: RESOURCE,
      response_type: 'code',
      scope: 'me:read me:write',
      state: 'abc',
    });
    const authz = await s.req(`/oauth/authorize?${qs}`);
    expect(authz.status).toBe(302);
    const location = new URL(authz.headers.get('location') as string);
    expect(`${location.origin}${location.pathname}`).toBe(`${WEB}/oauth/consent`);
    expect([...location.searchParams.keys()]).toEqual(['request']);
    const reqRow = s.db.one('oAuthAuthorizationRequest');
    const sensitive = [reqRow.consentNonce, challenge, VERIFIER, clientId] as string[];
    for (const value of sensitive.slice(0, 3)) {
      expect(location.href).not.toContain(value); // no nonce, no PKCE material in the URL
    }

    // 3. The user approves on the web (only part of what was asked for).
    const approved = await approveAuthorizationRequest(s.db.asDb(), {
      consentNonce: reqRow.consentNonce as string,
      grantedScopes: ['me:read'],
      issuer: ISSUER,
      now: s.clock.now,
      requestId: reqRow.id as string,
      userId: USER_ID,
    });
    const back = new URL(approved.redirectUrl);
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
    expect(back.searchParams.get('state')).toBe('abc');
    expect(back.searchParams.get('iss')).toBe(ISSUER);
    const code = back.searchParams.get('code') as string;

    // 4. Token exchange.
    const tokRes = await s.tokenReq({
      client_id: clientId,
      code,
      code_verifier: VERIFIER,
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT,
      resource: RESOURCE,
    });
    expect(tokRes.status).toBe(200);
    const t = (await tokRes.json()) as Tokens;
    expect(t).toMatchObject({ expires_in: 600, scope: 'me:read', token_type: 'Bearer' });
    expect(Object.keys(t).sort()).toEqual([
      'access_token',
      'expires_in',
      'refresh_token',
      'scope',
      'token_type',
    ]);

    // 5. Use it at /mcp: only the consented scope works, per-call.
    const { res: initRes, sessionId } = await s.mcpInit(t.access_token);
    expect(initRes.status).toBe(200);
    const ok = await s.callTool(t.access_token, sessionId, 'me_get_profile');
    expect(ok.status).toBe(200);
    const denied = await s.mcp(
      t.access_token,
      rpc(4, 'tools/call', {
        arguments: { confirm: false, display_name: 'x' },
        name: 'me_update_profile',
      }),
      { sessionId },
    );
    expect(denied.status).toBe(403); // asked for me:write, was granted only me:read

    // 6. Refresh rotates; the new pair works.
    const r1 = await s.refresh(clientId, t.refresh_token);
    expect(r1.status).toBe(200);
    const t2 = (await r1.json()) as Tokens;
    expect(t2.refresh_token).not.toBe(t.refresh_token);
    expect(await accepted(s, t2.access_token)).toBe(true);

    // 7. Revoke the family through the refresh token: everything dies, immediately.
    const rev = await s.form('/oauth/revoke', { client_id: clientId, token: t2.refresh_token });
    expect(rev.status).toBe(200);
    expect(await accepted(s, t.access_token)).toBe(false);
    expect(await accepted(s, t2.access_token)).toBe(false);
    expect(await err(await s.refresh(clientId, t2.refresh_token))).toBe('invalid_grant');
    expect(await err(await s.refresh(clientId, t.refresh_token))).toBe('invalid_grant');
    // the already-open session no longer works either
    expect((await s.mcp(t.access_token, rpc(5, 'tools/list'), { sessionId })).status).toBe(401);

    // 8. Nothing credential-shaped reached the logs.
    const out = JSON.stringify(s.logs);
    for (const secret of [
      t.access_token,
      t.refresh_token,
      t2.access_token,
      t2.refresh_token,
      code,
      VERIFIER,
      challenge,
      reqRow.consentNonce as string,
    ]) {
      expect(out, `log leaked ${String(secret).slice(0, 12)}...`).not.toContain(String(secret));
    }
  });

  it('the access token audience is the canonical resource, and PRM and the challenge agree with it', async () => {
    const clientId = await s.newClient();
    const t = await s.tokens(clientId);
    const claims = JSON.parse(
      Buffer.from(t.access_token.split('.')[1] as string, 'base64url').toString(),
    );
    expect(claims.aud).toBe(RESOURCE);
    expect(claims.iss).toBe(ISSUER);
    expect(claims.client_id).toBe(clientId);
    expect(claims.sub).toBe(USER_ID);
    expect(claims.scope).toBe('me:read');
    const header = JSON.parse(
      Buffer.from(t.access_token.split('.')[0] as string, 'base64url').toString(),
    );
    expect(header).toMatchObject({ alg: 'EdDSA', typ: 'at+jwt' });
    expect(claims.exp - claims.iat).toBe(600);

    const prm = (await (await s.req('/.well-known/oauth-protected-resource/mcp')).json()) as Record<
      string,
      unknown
    >;
    expect(prm.resource).toBe(claims.aud);
    const asMeta = (await (
      await s.req('/.well-known/oauth-authorization-server')
    ).json()) as Record<string, unknown>;
    expect(prm.authorization_servers).toEqual([asMeta.issuer]);
    const challengeRes = await s.mcp(undefined, rpc(1, 'tools/list'));
    expect(challengeRes.headers.get('www-authenticate')).toContain(
      `resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it('an access token expires after 10 minutes at /mcp, and refresh issues a working replacement', async () => {
    const clientId = await s.newClient();
    const t = await s.tokens(clientId);
    expect(await accepted(s, t.access_token)).toBe(true);
    s.clock.now = new Date(s.clock.now.getTime() + 11 * 60_000);
    expect(await accepted(s, t.access_token)).toBe(false);
    const r = await s.refresh(clientId, t.refresh_token);
    expect(r.status).toBe(200);
    expect(await accepted(s, ((await r.json()) as Tokens).access_token)).toBe(true);
  });
});

// ── authorize ────────────────────────────────────────────────────────────────

describe('GET /oauth/authorize validation', () => {
  const base = async (clientId: string, over: Record<string, string | undefined> = {}) => {
    const q: Record<string, string | undefined> = {
      client_id: clientId,
      code_challenge: await sha256Base64Url(VERIFIER),
      code_challenge_method: 'S256',
      redirect_uri: REDIRECT,
      resource: RESOURCE,
      response_type: 'code',
      scope: 'me:read',
      state: 'xyz',
      ...over,
    };
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) {
      if (v !== undefined) {
        sp.set(k, v);
      }
    }
    return `/oauth/authorize?${sp}`;
  };

  it.each([
    ['plain PKCE', { code_challenge_method: 'plain' }],
    ['lower-case s256', { code_challenge_method: 's256' }],
    ['no method', { code_challenge_method: undefined }],
    ['no challenge', { code_challenge: undefined }],
    ['short challenge', { code_challenge: 'abc' }],
    ['challenge with bad characters', { code_challenge: `${'a'.repeat(42)}+` }],
    ['response_type=token (implicit)', { response_type: 'token' }],
    ['response_type=code token', { response_type: 'code token' }],
    ['no resource', { resource: undefined }],
    ['foreign resource', { resource: 'https://evil.example/mcp' }],
    ['the web origin as resource', { resource: WEB }],
    ['resource with a trailing slash', { resource: `${RESOURCE}/` }],
    ['oversized state', { state: 's'.repeat(513) }],
  ])(
    '%s is refused by redirecting an error to the REGISTERED redirect_uri',
    async (_name, over) => {
      const clientId = await s.newClient();
      const res = await s.req(await base(clientId, over));
      expect(res.status).toBe(302);
      const loc = new URL(res.headers.get('location') as string);
      expect(`${loc.origin}${loc.pathname}`).toBe(REDIRECT);
      expect(loc.searchParams.get('error')).toBeTruthy();
      expect(loc.searchParams.get('code')).toBeNull();
      expect(loc.searchParams.get('iss')).toBe(ISSUER);
      expect(s.db.rows('oAuthAuthorizationRequest')).toHaveLength(0);
    },
  );

  it.each([
    ['unknown client', 'unknown'],
    ['malformed client id', 'not-a-uuid'],
    ['sql-ish client id', "' OR 1=1 --"],
  ])('%s: an error PAGE, never a redirect', async (_n, clientId) => {
    const res = await s.req(await base(clientId));
    expect(res.status).toBe(400);
    expect(res.headers.get('location')).toBeNull();
  });

  it.each([
    ['trailing slash', `${REDIRECT}/`],
    ['different path case', 'https://app.example.com/CALLBACK'],
    ['http downgrade', 'http://app.example.com/callback'],
    ['different port', 'https://app.example.com:8443/callback'],
    ['subdomain', 'https://x.app.example.com/callback'],
    ['userinfo trick', 'https://app.example.com@evil.example/callback'],
    ['query appended', `${REDIRECT}?next=https://evil.example`],
    ['path traversal', 'https://app.example.com/callback/../x'],
    ['fragment', `${REDIRECT}#frag`],
    ['empty', ''],
  ])(
    'redirect_uri %s does not match an https registration (exact match): error page',
    async (_n, redirect_uri) => {
      const clientId = await s.newClient();
      const res = await s.req(await base(clientId, { redirect_uri }));
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    },
  );

  it('drops unknown scopes, defaults to me:read, and enforces the registered scope ceiling', async () => {
    const clientId = await s.newClient({ scope: 'me:read me:write' });
    const dropped = await s.req(await base(clientId, { scope: 'bogus:scope me:write' }));
    expect(dropped.status).toBe(302);
    expect(s.db.one('oAuthAuthorizationRequest').scope).toBe('me:write');
    const none = await s.req(await base(clientId, { scope: undefined }));
    expect(none.status).toBe(302);
    // above the ceiling: nothing left to grant -> invalid_scope, never a silent widening
    const above = await s.req(await base(clientId, { scope: 'admin:privilege org:sessions' }));
    expect(new URL(above.headers.get('location') as string).searchParams.get('error')).toBe(
      'invalid_scope',
    );
  });

  it('consent can only grant a subset of what the request asked for', async () => {
    const clientId = await s.newClient();
    await expect(
      s.consent(clientId, { granted: ['admin:privilege'], scope: 'me:read' }),
    ).rejects.toThrow();
    await expect(s.consent(clientId, { granted: [], scope: 'me:read' })).rejects.toThrow();
  });

  it('an authorization request is single-use, expires after 10 minutes, and the consent nonce is required', async () => {
    const clientId = await s.newClient();
    const first = await s.consent(clientId);
    const row = s.db.one('oAuthAuthorizationRequest', (r) => r.id === first.requestId);
    await expect(
      approveAuthorizationRequest(s.db.asDb(), {
        consentNonce: row.consentNonce as string,
        grantedScopes: ['me:read'],
        issuer: ISSUER,
        now: s.clock.now,
        requestId: first.requestId,
        userId: USER_ID,
      }),
    ).rejects.toThrow(); // already completed

    const res = await s.req(await base(clientId));
    const id = new URL(res.headers.get('location') as string).searchParams.get('request') as string;
    await expect(
      approveAuthorizationRequest(s.db.asDb(), {
        consentNonce: 'x'.repeat(43),
        grantedScopes: ['me:read'],
        issuer: ISSUER,
        now: s.clock.now,
        requestId: id,
        userId: USER_ID,
      }),
    ).rejects.toThrow(); // wrong nonce
    const row2 = s.db.one('oAuthAuthorizationRequest', (r) => r.id === id);
    s.clock.now = new Date(s.clock.now.getTime() + 11 * 60_000);
    await expect(
      approveAuthorizationRequest(s.db.asDb(), {
        consentNonce: row2.consentNonce as string,
        grantedScopes: ['me:read'],
        issuer: ISSUER,
        now: s.clock.now,
        requestId: id,
        userId: USER_ID,
      }),
    ).rejects.toThrow(); // expired
  });

  it('a deactivated user cannot approve', async () => {
    const clientId = await s.newClient();
    s.setUser({ deactivatedAt: new Date() });
    await expect(s.consent(clientId)).rejects.toThrow();
  });
});

// ── token endpoint ───────────────────────────────────────────────────────────

describe('POST /oauth/token (authorization_code)', () => {
  const grant = async (clientId: string, over: Record<string, string | undefined> = {}) => {
    const c = await s.consent(clientId);
    const fields: Record<string, string | undefined> = {
      client_id: clientId,
      code: c.code,
      code_verifier: c.verifier,
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT,
      ...over,
    };
    return {
      code: c.code,
      good: fields as Record<string, string>,
      res: await s.tokenReq(
        Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as Record<
          string,
          string
        >,
      ),
    };
  };

  it('accepts only S256: a verifier that does not hash to the challenge is invalid_grant, every variant', async () => {
    const clientId = await s.newClient();
    const challenge = await sha256Base64Url(VERIFIER);
    for (const verifier of [
      'w'.repeat(50), // wrong
      challenge, // the challenge presented as the verifier (a "plain" attempt)
      VERIFIER.slice(0, 42), // too short for RFC 7636
      'v'.repeat(129), // too long
      `${'v'.repeat(49)}+`, // outside the unreserved alphabet
      `${'v'.repeat(49)} `,
      '',
    ]) {
      const { res } = await grant(clientId, { code_verifier: verifier || undefined });
      expect(res.status, verifier.slice(0, 10)).toBe(400);
      expect(['invalid_grant', 'invalid_request']).toContain(await err(res));
    }
  });

  it('binds the code to client, redirect_uri, resource and PKCE; none of the failures burn the holder`s code', async () => {
    const a = await s.newClient();
    const b = await s.newClient();
    const c = await s.consent(a);
    const good = {
      client_id: a,
      code: c.code,
      code_verifier: c.verifier,
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT,
    };
    // another client (even a valid one) redeeming this code
    expect(await err(await s.tokenReq({ ...good, client_id: b }))).toBe('invalid_grant');
    // a different redirect_uri
    expect(
      await err(await s.tokenReq({ ...good, redirect_uri: 'https://app.example.com/other' })),
    ).toBe('invalid_grant');
    // another audience
    expect(await err(await s.tokenReq({ ...good, resource: 'https://evil.example/mcp' }))).toBe(
      'invalid_target',
    );
    expect(await err(await s.tokenReq({ ...good, resource: `${RESOURCE}/` }))).toBe(
      'invalid_target',
    );
    // unknown / missing client
    expect(
      await err(await s.tokenReq({ ...good, client_id: '00000000-0000-4000-8000-000000000000' })),
    ).toBe('invalid_client');
    expect(await err(await s.tokenReq({ ...good, client_id: '' }))).toBe('invalid_client');
    // the legitimate holder still redeems it
    expect((await s.tokenReq({ ...good, resource: RESOURCE })).status).toBe(200);
  });

  it('a code expires after 60 seconds', async () => {
    const clientId = await s.newClient();
    const c = await s.consent(clientId);
    s.clock.now = new Date(s.clock.now.getTime() + 61_000);
    const res = await s.tokenReq({
      client_id: clientId,
      code: c.code,
      code_verifier: c.verifier,
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT,
    });
    expect(await err(res)).toBe('invalid_grant');
  });

  it('a replayed code is invalid_grant AND revokes the tokens that code already produced', async () => {
    const clientId = await s.newClient();
    const c = await s.consent(clientId);
    const body = {
      client_id: clientId,
      code: c.code,
      code_verifier: c.verifier,
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT,
    };
    const first = (await (await s.tokenReq(body)).json()) as Tokens;
    expect(await accepted(s, first.access_token)).toBe(true);
    expect(await err(await s.tokenReq(body))).toBe('invalid_grant');
    expect(await accepted(s, first.access_token)).toBe(false);
    expect(await err(await s.refresh(clientId, first.refresh_token))).toBe('invalid_grant');
  });

  it('refuses other grant types, other content types, duplicate parameters, oversize bodies and GET', async () => {
    const clientId = await s.newClient();
    for (const grant_type of [
      'password',
      'client_credentials',
      'implicit',
      'urn:ietf:params:oauth:grant-type:jwt-bearer',
      '',
    ]) {
      const res = await s.tokenReq({
        client_id: clientId,
        grant_type,
        password: 'x',
        username: 'y',
      });
      expect(res.status).toBe(400);
      expect(await err(res)).toBe('unsupported_grant_type');
    }
    const json = await s.req('/oauth/token', {
      body: JSON.stringify({ client_id: clientId }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });
    expect(json.status).toBe(400);
    const dup = await s.req('/oauth/token', {
      body: `client_id=${clientId}&client_id=${clientId}&grant_type=refresh_token`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    });
    expect(dup.status).toBe(400);
    const big = await s.req('/oauth/token', {
      body: `client_id=${clientId}&pad=${'x'.repeat(20_000)}`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    });
    expect(big.status).toBe(413);
    expect((await s.req('/oauth/token')).status).toBe(404);
  });

  it('every response, success or failure, is no-store with the security headers', async () => {
    const clientId = await s.newClient();
    for (const res of [
      await s.tokenReq({ client_id: clientId, grant_type: 'password' }),
      (await grant(clientId)).res,
    ]) {
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('pragma')).toBe('no-cache');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    }
  });

  it('a client that did not register the grant cannot use it', async () => {
    const codeOnly = await s.newClient({ grant_types: ['authorization_code'] });
    const t = await s.tokens(codeOnly);
    expect(await err(await s.refresh(codeOnly, t.refresh_token))).toBe('unauthorized_client');
  });
});

// ── refresh ──────────────────────────────────────────────────────────────────

describe('refresh rotation and strict reuse detection', () => {
  it('rotates: the new pair works, scope can only shrink, the audience is checked', async () => {
    const clientId = await s.newClient();
    const t = await s.tokens(clientId, { scope: 'me:read me:write' });
    expect(t.scope).toBe('me:read me:write');
    expect(
      await err(await s.refresh(clientId, t.refresh_token, { scope: 'me:read admin:write' })),
    ).toBe('invalid_scope');
    expect(
      await err(
        await s.refresh(clientId, t.refresh_token, { resource: 'https://evil.example/mcp' }),
      ),
    ).toBe('invalid_target');
    const narrowed = await s.refresh(clientId, t.refresh_token, {
      resource: RESOURCE,
      scope: 'me:read',
    });
    expect(narrowed.status).toBe(200);
    const t2 = (await narrowed.json()) as Tokens;
    expect(t2.scope).toBe('me:read');
    // the narrower token really is narrower at /mcp
    const { sessionId } = await s.mcpInit(t2.access_token);
    const write = await s.mcp(
      t2.access_token,
      rpc(4, 'tools/call', {
        arguments: { confirm: false, display_name: 'x' },
        name: 'me_update_profile',
      }),
      { sessionId },
    );
    expect(write.status).toBe(403);
  });

  it('a refresh token is bound to its client and to the refresh_token prefix', async () => {
    const a = await s.newClient();
    const b = await s.newClient();
    const t = await s.tokens(a);
    expect(await err(await s.refresh(b, t.refresh_token))).toBe('invalid_grant');
    expect(await err(await s.refresh(a, t.access_token))).toBe('invalid_grant'); // an access JWT is not a refresh token
    expect(await err(await s.refresh(a, `mcr_${'A'.repeat(43)}`))).toBe('invalid_grant');
    // the victim's family is untouched by the foreign attempts
    expect((await s.refresh(a, t.refresh_token)).status).toBe(200);
  });

  it('STRICT rotation: a spent token replayed immediately is reuse; the victim branch dies too and an alert-grade row is written', async () => {
    const clientId = await s.newClient();
    const t = await s.tokens(clientId);
    const victim = (await (await s.refresh(clientId, t.refresh_token)).json()) as Tokens;
    expect(await accepted(s, victim.access_token)).toBe(true);
    // The attacker replays the spent token at once (no grace window, no sibling).
    expect(await err(await s.refresh(clientId, t.refresh_token))).toBe('invalid_grant');
    expect(s.db.audits('MCP_TOKEN_REUSE_DETECTED')).toHaveLength(1);
    expect(s.db.audits('MCP_TOKEN_REFRESH_RACE')).toHaveLength(0);
    expect(await accepted(s, victim.access_token)).toBe(false);
    expect(await err(await s.refresh(clientId, victim.refresh_token))).toBe('invalid_grant');
    // a second attempt on the dead family does not raise a second alert
    expect(s.db.audits('MCP_TOKEN_REUSE_DETECTED')).toHaveLength(1);
  });

  it('two simultaneous refreshes of one token: one succeeds, the family is then revoked', async () => {
    const clientId = await s.newClient();
    const t = await s.tokens(clientId);
    const [one, two] = await Promise.all([
      s.refresh(clientId, t.refresh_token),
      s.refresh(clientId, t.refresh_token),
    ]);
    expect([one.status, two.status].sort()).toEqual([200, 400]);
    const okRes = one.status === 200 ? one : two;
    const winner = (await okRes.json()) as Tokens;
    expect(await accepted(s, winner.access_token)).toBe(false);
    expect(s.db.audits('MCP_TOKEN_REUSE_DETECTED')).toHaveLength(1);
  });

  it('REUSE later revokes the whole family: every access and refresh token dies at once', async () => {
    const clientId = await s.newClient();
    const t = await s.tokens(clientId);
    const r1 = (await (await s.refresh(clientId, t.refresh_token)).json()) as Tokens;
    expect(await accepted(s, r1.access_token)).toBe(true);
    s.clock.now = new Date(s.clock.now.getTime() + 31_000);
    // the attacker (or a confused client) replays the ORIGINAL refresh token
    expect(await err(await s.refresh(clientId, t.refresh_token))).toBe('invalid_grant');
    expect(s.db.audits('MCP_TOKEN_REUSE_DETECTED')).toHaveLength(1);
    // the legitimate descendant is dead too, at the resource server, immediately
    expect(await accepted(s, r1.access_token)).toBe(false);
    expect(await err(await s.refresh(clientId, r1.refresh_token))).toBe('invalid_grant');
  });

  it('reuse revokes the family when the child access token was already used', async () => {
    const clientId = await s.newClient();
    const t = await s.tokens(clientId);
    const child = (await (await s.refresh(clientId, t.refresh_token)).json()) as Tokens;
    expect(await accepted(s, child.access_token)).toBe(true); // sets last_used_at on the child
    expect(await err(await s.refresh(clientId, t.refresh_token))).toBe('invalid_grant');
    expect(await accepted(s, child.access_token)).toBe(false);
  });

  it('reuse by a DIFFERENT client never produces a sibling', async () => {
    const a = await s.newClient();
    const b = await s.newClient();
    const t = await s.tokens(a);
    await s.refresh(a, t.refresh_token);
    expect(await err(await s.refresh(b, t.refresh_token))).toBe('invalid_grant');
  });

  it('tier-2 families end after 8 hours; a GitHub-org deployment caps others at 30 days', async () => {
    const clientId = await s.newClient();
    const t = await s.tokens(clientId, { scope: 'me:read me:privacy' });
    s.clock.now = new Date(s.clock.now.getTime() + 8 * 3600_000 + 60_000);
    expect(await err(await s.refresh(clientId, t.refresh_token))).toBe('invalid_grant');

    const org = await stack({ githubOrg: true });
    const c2 = await org.newClient();
    const t2 = await org.tokens(c2);
    org.clock.now = new Date(org.clock.now.getTime() + 31 * 24 * 3600_000);
    expect(await err(await org.refresh(c2, t2.refresh_token))).toBe('invalid_grant');

    const plain = await s.newClient();
    const t3 = await s.tokens(plain);
    s.clock.now = new Date(s.clock.now.getTime() + 31 * 24 * 3600_000);
    // sliding window is 30 days: an unused 31-day-old refresh token is gone as well
    expect(await err(await s.refresh(plain, t3.refresh_token))).toBe('invalid_grant');
  });

  it('deactivating the user or revoking consent stops refresh and kills access tokens at /mcp', async () => {
    const clientId = await s.newClient();
    const t = await s.tokens(clientId);
    expect(await accepted(s, t.access_token)).toBe(true);
    s.setUser({ deactivatedAt: new Date() });
    expect(await accepted(s, t.access_token)).toBe(false);
    expect(await err(await s.refresh(clientId, t.refresh_token))).toBe('invalid_grant');
    s.setUser({ deactivatedAt: null });

    const t2 = await s.tokens(clientId);
    s.db.rows('oAuthConsent').forEach((c) => {
      c.revokedAt = new Date();
    });
    expect(await err(await s.refresh(clientId, t2.refresh_token))).toBe('invalid_grant');
  });

  it('disabling a client stops refresh and new authorizations', async () => {
    const clientId = await s.newClient();
    const t = await s.tokens(clientId);
    s.db.one('oAuthClient', (r) => r.id === clientId).disabledAt = new Date();
    expect(await err(await s.refresh(clientId, t.refresh_token))).toBe('invalid_client');
    const res = await s.req(`/oauth/authorize?client_id=${clientId}&response_type=code`);
    expect(res.status).toBe(400);
  });
});

// ── revoke ───────────────────────────────────────────────────────────────────

describe('POST /oauth/revoke', () => {
  it('revoking an ACCESS token kills exactly that token at /mcp; the refresh token and siblings live on', async () => {
    const clientId = await s.newClient();
    const t = await s.tokens(clientId);
    const sibling = (await (await s.refresh(clientId, t.refresh_token)).json()) as Tokens;
    expect(await accepted(s, t.access_token)).toBe(true);
    const rev = await s.form('/oauth/revoke', {
      client_id: clientId,
      token: t.access_token,
      token_type_hint: 'access_token',
    });
    expect(rev.status).toBe(200);
    expect(await accepted(s, t.access_token)).toBe(false);
    expect(await accepted(s, sibling.access_token)).toBe(true);
    expect((await s.refresh(clientId, sibling.refresh_token)).status).toBe(200);
  });

  it('is not an oracle: valid, invalid, foreign and replayed requests all answer the same empty 200', async () => {
    const a = await s.newClient();
    const b = await s.newClient();
    const t = await s.tokens(a);
    const answers: [number, string][] = [];
    for (const fields of [
      { client_id: a, token: t.access_token }, // valid
      { client_id: a, token: t.access_token }, // replay
      { client_id: b, token: t.refresh_token }, // someone else's client
      { client_id: a, token: 'garbage' },
      { client_id: a, token: `mcr_${'x'.repeat(43)}` },
      { client_id: 'not-a-uuid', token: t.refresh_token },
      { client_id: a, token: 'x'.repeat(5000) },
    ]) {
      const res = await s.form('/oauth/revoke', fields);
      expect(res.headers.get('cache-control')).toBe('no-store');
      answers.push([res.status, await res.text()]);
    }
    expect(new Set(answers.map((x) => JSON.stringify(x))).size).toBe(1);
    expect(answers[0]).toEqual([200, '']);
    // the foreign-client attempt did NOT revoke the real family
    expect((await s.refresh(a, t.refresh_token)).status).toBe(200);
  });

  it('rejects malformed revocation requests, and is rate limited', async () => {
    const clientId = await s.newClient();
    expect((await s.form('/oauth/revoke', { client_id: clientId })).status).toBe(400);
    expect((await s.form('/oauth/revoke', { token: 'x' })).status).toBe(400);
    const json = await s.req('/oauth/revoke', {
      body: '{}',
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });
    expect(json.status).toBe(400);
    const limited = await makeHarness({ config: { mcp_rate_token_per_min_ip: 3 } });
    for (let i = 0; i < 3; i++) {
      expect(
        (
          await limited.form(
            '/oauth/revoke',
            { client_id: clientId, token: 'x' },
            { ip: '198.51.100.5' },
          )
        ).status,
      ).toBe(200);
    }
    const over = await limited.form(
      '/oauth/revoke',
      { client_id: clientId, token: 'x' },
      { ip: '198.51.100.5' },
    );
    expect(over.status).toBe(429);
    expect(over.headers.get('retry-after')).toBeTruthy();
  });
});

// ── redirect URI rules ───────────────────────────────────────────────────────

describe('redirect URI rules at registration and authorization', () => {
  const register = (redirect_uris: unknown) =>
    s.req('/oauth/register', {
      body: JSON.stringify({ client_name: 'x', redirect_uris, token_endpoint_auth_method: 'none' }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });

  it.each([
    'https://app.example.com/cb',
    'https://app.example.com:8443/a/b?c=d',
    'http://127.0.0.1/cb',
    'http://127.0.0.1:53124/callback',
    'http://[::1]:8080/cb',
    'http://localhost:33418/callback',
    'cursor://anysphere.cursor-mcp/oauth/callback',
    'vscode://ms-vscode.mcp/cb',
    'com.example.app:/oauth2redirect',
    'com.example.my-app://callback',
    'vscode-insiders://ms-vscode.mcp/cb',
  ])('accepts %s', async (uri) => {
    expect((await register([uri])).status).toBe(201);
  });

  it.each([
    ['an http subdomain of localhost', 'http://app.localhost:3000/cb'],
    ['https localhost', 'https://localhost/cb'],
    ['a subdomain of localhost', 'https://app.localhost/cb'],
    ['http on a real host', 'http://app.example.com/cb'],
    ['loopback lookalike', 'http://127.0.0.1.evil.example/cb'],
    ['other loopback address', 'http://127.0.0.2/cb'],
    ['0.0.0.0', 'http://0.0.0.0/cb'],
    ['an fragment', 'https://app.example.com/cb#x'],
    ['userinfo', 'https://user:pw@app.example.com/cb'],
    ['userinfo without password', 'https://user@app.example.com/cb'],
    ['wildcard', 'https://*.example.com/cb'],
    ['backslash', 'https://app.example.com\\@evil.example/cb'],
    ['whitespace', 'https://app.example.com/c b'],
    ['control character', 'https://app.example.com/cb\u0000'],
    ['javascript:', 'javascript:alert(1)'],
    ['data:', 'data:text/html,<script>alert(1)</script>'],
    ['file:', 'file:///etc/passwd'],
    ['relative', '/callback'],
    ['scheme-only custom', 'myapp:'],
    ['dotless private-use scheme (policy: reverse-DNS only)', 'myapp://callback'],
    ['uppercase custom scheme', 'Com.Example.App://callback'],
    ['invisible character', 'https://app.example.com/\u200bcb'],
    ['overlong', `https://app.example.com/${'a'.repeat(2100)}`],
    ['not a string', 12345],
    ['empty string', ''],
  ])('rejects %s', async (_name, uri) => {
    const res = await register([uri]);
    expect(res.status).toBe(400);
    expect(await err(res)).toBe('invalid_redirect_uri');
  });

  it('bounds the list: 1 to 10 entries, none empty', async () => {
    expect((await register([])).status).toBe(400);
    expect((await register(undefined)).status).toBe(400);
    expect((await register('https://app.example.com/cb')).status).toBe(400);
    const eleven = Array.from({ length: 11 }, (_, i) => `https://app.example.com/${i}`);
    expect((await register(eleven)).status).toBe(400);
    expect((await register(eleven.slice(0, 10))).status).toBe(201);
  });

  it('loopback redirects ignore the port, nothing else, at authorize time', async () => {
    const clientId = await s.newClient({ redirect_uris: ['http://127.0.0.1:1111/cb'] });
    const ok = await s.consent(clientId, { redirect: 'http://127.0.0.1:60123/cb' });
    expect(new URL(ok.location).hostname).toBe('127.0.0.1');
    expect(new URL(ok.location).port).toBe('60123');
    for (const redirect of [
      'http://127.0.0.1:60123/other',
      'http://127.0.0.1:60123/cb?x=1',
      'http://localhost:60123/cb',
      'https://127.0.0.1:60123/cb',
      'http://[::1]:60123/cb',
    ]) {
      const q = new URLSearchParams({
        client_id: clientId,
        code_challenge: await sha256Base64Url(VERIFIER),
        code_challenge_method: 'S256',
        redirect_uri: redirect,
        resource: RESOURCE,
        response_type: 'code',
      });
      const res = await s.req(`/oauth/authorize?${q}`);
      expect(res.status, redirect).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    }
  });

  it('localhost redirects need a port, ignore which one, and never match an IP literal', async () => {
    const clientId = await s.newClient({ redirect_uris: ['http://localhost:1111/callback'] });
    const ok = await s.consent(clientId, { redirect: 'http://localhost:60123/callback' });
    expect(new URL(ok.location).host).toBe('localhost:60123');
    for (const redirect of [
      'http://localhost/callback',
      'http://localhost:60123/other',
      'http://127.0.0.1:60123/callback',
      'http://[::1]:60123/callback',
      'http://a.localhost:60123/callback',
      'https://localhost:60123/callback',
    ]) {
      const q = new URLSearchParams({
        client_id: clientId,
        code_challenge: await sha256Base64Url(VERIFIER),
        code_challenge_method: 'S256',
        redirect_uri: redirect,
        resource: RESOURCE,
        response_type: 'code',
      });
      const res = await s.req(`/oauth/authorize?${q}`);
      expect(res.status, redirect).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    }
  });

  it('custom schemes match exactly (no prefix, no case folding of the path)', async () => {
    const clientId = await s.newClient({
      redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback'],
    });
    expect(
      (await s.consent(clientId, { redirect: 'cursor://anysphere.cursor-mcp/oauth/callback' }))
        .location,
    ).toContain('cursor://');
    for (const redirect of [
      'cursor://anysphere.cursor-mcp/oauth/callback/x',
      'cursor://anysphere.cursor-mcp/OAUTH/callback',
      'cursor://evil.app/oauth/callback',
      'vscode://anysphere.cursor-mcp/oauth/callback',
    ]) {
      const q = new URLSearchParams({
        client_id: clientId,
        code_challenge: await sha256Base64Url(VERIFIER),
        code_challenge_method: 'S256',
        redirect_uri: redirect,
        resource: RESOURCE,
        response_type: 'code',
      });
      expect((await s.req(`/oauth/authorize?${q}`)).status, redirect).toBe(400);
    }
  });
});

// ── dynamic client registration abuse ────────────────────────────────────────

describe('POST /oauth/register abuse bounds', () => {
  const post = (
    body: string | object,
    headers: Record<string, string> = { 'content-type': 'application/json' },
    ip?: string,
  ) =>
    s.req('/oauth/register', {
      body: typeof body === 'string' ? body : JSON.stringify(body),
      headers,
      method: 'POST',
      ...(ip ? { ip } : {}),
    });
  const valid = { client_name: 'x', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' };

  it('caps the body at 16 KiB, declared or streamed', async () => {
    expect((await post({ ...valid, pad: 'x'.repeat(17 * 1024) })).status).toBe(413);
    expect(
      (
        await post(JSON.stringify({ ...valid, pad: 'x'.repeat(17 * 1024) }), {
          'content-length': '10',
          'content-type': 'application/json',
        })
      ).status,
    ).toBe(413);
    expect(
      (
        await post(JSON.stringify(valid), {
          'content-length': '999999',
          'content-type': 'application/json',
        })
      ).status,
    ).toBe(413);
    expect(s.db.rows('oAuthClient')).toHaveLength(0);
  });

  it('bounds every field and never echoes or stores what it does not know', async () => {
    const res = await post({
      ...valid,
      client_id: 'attacker-chosen-id',
      client_name: `${'N'.repeat(500)}\u0000\u202e\n`,
      client_secret: 'attacker-chosen',
      client_uri: 'https://client.example.com',
      created_at: '1999-01-01',
      disabledAt: '2001-01-01',
      is_admin: true,
      logo_uri: 'https://client.example.com/logo.png',
      registrationIp: '1.1.1.1',
      scope: 'me:read bogus admin:privilege',
      software_id: 'S'.repeat(3000),
      software_version: 'V'.repeat(3000),
      ...Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`extra_${i}`, 'y'.repeat(20)])),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.client_id).not.toBe('attacker-chosen-id');
    expect(body.client_secret).toBeUndefined();
    expect(Object.keys(body).filter((k) => k.startsWith('extra_') || k === 'is_admin')).toEqual([]);
    expect((body.client_name as string).length).toBeLessThanOrEqual(100);
    expect([...(body.client_name as string)].some((ch) => '\u0000\u202e\n'.includes(ch))).toBe(
      false,
    );
    expect(body.scope).toBe('me:read admin:privilege'); // unknown dropped (known scopes remain a CEILING, not a grant)
    expect((body.software_id as string).length).toBeLessThanOrEqual(200);
    const row = s.db.one('oAuthClient');
    expect(row.id).not.toBe('attacker-chosen-id');
    expect(row.disabledAt).toBeNull();
    expect(row.registrationIp).toBe('203.0.113.7');
    expect(
      Object.keys(row).filter(
        (k) => k.startsWith('extra_') || k === 'is_admin' || k === 'clientSecret',
      ),
    ).toEqual([]);
    expect(row.createdAt).toEqual(s.clock.now);
  });

  it.each([
    ['confidential client', { token_endpoint_auth_method: 'client_secret_basic' }],
    ['private_key_jwt', { token_endpoint_auth_method: 'private_key_jwt' }],
    ['implicit response type', { response_types: ['token'] }],
    ['hybrid response type', { response_types: ['code', 'id_token'] }],
    ['password grant', { grant_types: ['authorization_code', 'password'] }],
    ['client_credentials', { grant_types: ['client_credentials'] }],
    ['no authorization_code', { grant_types: ['refresh_token'] }],
    ['empty grant_types', { grant_types: [] }],
    ['grant_types not an array', { grant_types: 'authorization_code' }],
    ['an object as client_name', { client_name: { a: 1 } }],
    ['http client_uri', { client_uri: 'http://client.example.com' }],
    ['javascript logo_uri', { logo_uri: 'javascript:alert(1)' }],
    ['client_uri with userinfo', { client_uri: 'https://u:p@client.example.com' }],
    ['scope as array', { scope: ['me:read'] }],
    ['huge scope', { scope: 'me:read '.repeat(500) }],
  ])('rejects %s', async (_n, over) => {
    const res = await post({ ...valid, ...over });
    expect(res.status).toBe(400);
    expect(['invalid_client_metadata', 'invalid_redirect_uri']).toContain(await err(res));
    expect(s.db.rows('oAuthClient')).toHaveLength(0);
  });

  it('rejects non-JSON, non-object and malformed bodies without a 5xx', async () => {
    for (const [body, headers] of [
      ['name=x', { 'content-type': 'application/x-www-form-urlencoded' }],
      ['{}', { 'content-type': 'text/plain' }],
      ['[]', { 'content-type': 'application/json' }],
      ['null', { 'content-type': 'application/json' }],
      ['"str"', { 'content-type': 'application/json' }],
      ['{', { 'content-type': 'application/json' }],
      ['', { 'content-type': 'application/json' }],
      [`${'['.repeat(5000)}${']'.repeat(5000)}`, { 'content-type': 'application/json' }],
    ] as [string, Record<string, string>][]) {
      const res = await post(body, headers);
      expect(res.status, body.slice(0, 20)).toBeGreaterThanOrEqual(400);
      expect(res.status, body.slice(0, 20)).toBeLessThan(500);
    }
  });

  it('is limited to 10 registrations per IP per hour, 429 with Retry-After, other IPs unaffected', async () => {
    for (let i = 0; i < 10; i++) {
      expect((await post(valid, undefined, '198.51.100.77')).status).toBe(201);
    }
    const over = await post(valid, undefined, '198.51.100.77');
    expect(over.status).toBe(429);
    expect(over.headers.get('retry-after')).toMatch(/^\d+$/);
    expect(s.db.rows('oAuthClient')).toHaveLength(10);
    expect((await post(valid, undefined, '198.51.100.78')).status).toBe(201);
    // a spoofed leftmost X-Forwarded-For does not buy a new bucket
    const spoof = await s.app.request('/oauth/register', {
      body: JSON.stringify(valid),
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.1.1.1, 198.51.100.77' },
      method: 'POST',
    });
    expect(spoof.status).toBe(429);
    // an hour later the window has refilled
    s.clock.now = new Date(s.clock.now.getTime() + 61 * 60_000);
    expect((await post(valid, undefined, '198.51.100.77')).status).toBe(201);
  });

  it('rate limits the token endpoint per IP and per (client, IP); a stranger cannot lock a client out', async () => {
    const clientId = await s.newClient();
    const bad = {
      client_id: clientId,
      code: 'x',
      code_verifier: 'y'.repeat(50),
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT,
    };
    const statuses: number[] = [];
    for (let i = 0; i < 25; i++) {
      statuses.push((await s.tokenReq(bad, { ip: '198.51.100.20' })).status);
    }
    expect(statuses.slice(0, 10).every((x) => x === 400)).toBe(true);
    expect(statuses).toContain(429);
    // the same client from another address is not locked out
    const c = await s.consent(clientId);
    const ok = await s.tokenReq(
      {
        client_id: clientId,
        code: c.code,
        code_verifier: c.verifier,
        grant_type: 'authorization_code',
        redirect_uri: REDIRECT,
      },
      { ip: '198.51.100.21' },
    );
    expect(ok.status).toBe(200);
  });
});
