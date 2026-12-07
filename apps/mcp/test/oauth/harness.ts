import { loadKeyPair, type McpKeyPair } from '@ai-agents-observability/auth/server';
import {
  approveAuthorizationRequest,
  type DbClient,
  sha256Base64Url,
} from '@ai-agents-observability/oauth';
import { Hono } from 'hono';
import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose';
import pino from 'pino';

import { InMemoryRateLimiter } from '../../src/lib/rate-limit';
import { createOAuthRoutes, type OAuthConfig, type OAuthDeps } from '../../src/oauth';
import { FakeDb } from './fake-db';

export const ISSUER = 'https://mcp.example.com';
export const RESOURCE = 'https://mcp.example.com/mcp';
export const WEB = 'https://observability.example.com';
export const USER_ID = '11111111-1111-4111-8111-111111111111';
export const REDIRECT = 'https://app.example.com/callback';
export const VERIFIER = 'v'.repeat(50);

export async function makePemPair(): Promise<{ privatePem: string; publicPem: string }> {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true });
  return { privatePem: await exportPKCS8(privateKey), publicPem: await exportSPKI(publicKey) };
}

export async function makeKeyPair(): Promise<McpKeyPair> {
  return loadKeyPair(await makePemPair());
}

export function baseConfig(overrides: Partial<OAuthConfig> = {}): OAuthConfig {
  return {
    github_allowed_org: undefined,
    mcp_allowed_origins: ['https://inspector.example.com'],
    mcp_public_url: ISSUER,
    mcp_rate_authorize_per_min_ip: 60,
    mcp_rate_ipv6_prefix_ceiling_multiplier: 8,
    mcp_rate_register_per_hour_ip: 10,
    mcp_rate_token_failures_per_15min: 20,
    mcp_rate_token_failures_per_15min_ip: 200,
    mcp_rate_token_per_min_client: 10,
    mcp_rate_token_per_min_ip: 30,
    trusted_proxy_count: 1,
    web_public_url: WEB,
    ...overrides,
  };
}

export type Harness = {
  app: Hono;
  db: FakeDb;
  deps: OAuthDeps;
  clock: { now: Date };
  limiter: InMemoryRateLimiter;
  /** Run `fn` as a request from `ip` (one proxy hop, as in production). */
  req: (path: string, init?: RequestInit & { ip?: string | undefined }) => Promise<Response>;
  form: (
    path: string,
    fields: Record<string, string>,
    opts?: { ip?: string | undefined; headers?: Record<string, string> },
  ) => Promise<Response>;
};

export async function makeHarness(
  opts: { config?: Partial<OAuthConfig>; publicKeys?: OAuthDeps['publicKeys'] } = {},
): Promise<Harness> {
  const db = new FakeDb();
  db.rows('user').push({ deactivatedAt: null, id: USER_ID, orgRole: 'MEMBER' });
  const keyPair = await makeKeyPair();
  const clock = { now: new Date('2026-01-01T00:00:00Z') };
  const clockNow = () => clock.now.getTime();
  const limiter = new InMemoryRateLimiter({ now: clockNow });
  const deps: OAuthDeps = {
    config: baseConfig(opts.config),
    db: db.asDb() as unknown as DbClient,
    keyPair,
    limiter,
    logger: pino({ level: 'silent' }),
    now: () => clock.now,
    publicKeys: opts.publicKeys ?? [keyPair],
  };
  const app = new Hono();
  app.route(
    '/',
    createOAuthRoutes(async () => deps),
  );
  const withIp = (init: (RequestInit & { ip?: string | undefined }) | undefined): RequestInit => {
    const { ip, headers, ...rest } = init ?? {};
    const h = new Headers(headers);
    h.set('x-forwarded-for', ip ?? '203.0.113.7');
    return { ...rest, headers: h };
  };
  return {
    app,
    clock,
    db,
    deps,
    form: (path, fields, o = {}) =>
      Promise.resolve(
        app.request(
          path,
          withIp({
            body: new URLSearchParams(fields).toString(),
            headers: { 'content-type': 'application/x-www-form-urlencoded', ...o.headers },
            ip: o.ip,
            method: 'POST',
          }),
        ),
      ),
    limiter,
    req: (path, init) => Promise.resolve(app.request(path, withIp(init))),
  };
}

export async function registerClient(
  h: Harness,
  body: Record<string, unknown> = {},
): Promise<string> {
  const res = await h.req('/oauth/register', {
    body: JSON.stringify({
      client_name: 'Test App',
      grant_types: ['authorization_code', 'refresh_token'],
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'none',
      ...body,
    }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  });
  if (res.status !== 201) {
    throw new Error(`register failed: ${res.status} ${await res.text()}`);
  }
  return ((await res.json()) as { client_id: string }).client_id;
}

export async function authorizeQuery(
  clientId: string,
  overrides: Record<string, string | undefined> = {},
): Promise<string> {
  const q: Record<string, string | undefined> = {
    client_id: clientId,
    code_challenge: await sha256Base64Url(VERIFIER),
    code_challenge_method: 'S256',
    redirect_uri: REDIRECT,
    resource: RESOURCE,
    response_type: 'code',
    scope: 'me:read',
    state: 'xyz',
    ...overrides,
  };
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v !== undefined) {
      sp.set(k, v);
    }
  }
  return sp.toString();
}

/** Drive authorize through the HTTP layer, then play the web consent decision. */
export async function authorizeAndApprove(
  h: Harness,
  clientId: string,
  overrides: Record<string, string | undefined> = {},
): Promise<{ code: string; requestId: string }> {
  const res = await h.req(`/oauth/authorize?${await authorizeQuery(clientId, overrides)}`);
  if (res.status !== 302) {
    throw new Error(`authorize failed: ${res.status} ${await res.text()}`);
  }
  const location = new URL(res.headers.get('location') as string);
  const requestId = location.searchParams.get('request') as string;
  const row = h.db.one('oAuthAuthorizationRequest', (r) => r.id === requestId);
  const approved = await approveAuthorizationRequest(h.db.asDb(), {
    consentNonce: row.consentNonce as string,
    grantedScopes: ['me:read'],
    issuer: ISSUER,
    now: h.clock.now,
    requestId,
    userId: USER_ID,
  });
  const code = new URL(approved.redirectUrl).searchParams.get('code') as string;
  return { code, requestId };
}

export type TokenBody = {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  scope: string;
};

export async function firstTokens(h: Harness, clientId: string): Promise<TokenBody> {
  const { code } = await authorizeAndApprove(h, clientId);
  const res = await h.form('/oauth/token', {
    client_id: clientId,
    code,
    code_verifier: VERIFIER,
    grant_type: 'authorization_code',
    redirect_uri: REDIRECT,
    resource: RESOURCE,
  });
  if (res.status !== 200) {
    throw new Error(`token failed: ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as TokenBody;
}
