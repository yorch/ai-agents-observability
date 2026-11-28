import { loadPublicKey, signMcpAccessToken } from '@ai-agents-observability/auth/server';
import { SCOPES } from '@ai-agents-observability/schemas';
import { describe, expect, it } from 'vitest';

import { ISSUER, makeHarness, makePemPair, RESOURCE } from './harness';

describe('protected resource metadata (RFC 9728)', () => {
  it('serves the path-suffixed form with the canonical resource', async () => {
    const h = await makeHarness();
    const res = await h.req('/.well-known/oauth-protected-resource/mcp');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.resource).toBe(RESOURCE);
    expect(body.authorization_servers).toEqual([ISSUER]);
    expect(body.bearer_methods_supported).toEqual(['header']);
    expect(body.scopes_supported).toEqual([...SCOPES]);
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
  });

  it('also serves the root form with the same document', async () => {
    const h = await makeHarness();
    const root = await h.req('/.well-known/oauth-protected-resource');
    const path = await h.req('/.well-known/oauth-protected-resource/mcp');
    expect(root.status).toBe(200);
    expect(await root.json()).toEqual(await path.json());
  });

  it('is readable cross-origin and answers preflight', async () => {
    const h = await makeHarness();
    const res = await h.req('/.well-known/oauth-protected-resource/mcp', {
      headers: { origin: 'https://anything.example' },
    });
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    const pre = await h.req('/.well-known/oauth-protected-resource/mcp', { method: 'OPTIONS' });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe('*');
  });
});

describe('authorization server metadata (RFC 8414)', () => {
  it('advertises exactly what the endpoints support', async () => {
    const h = await makeHarness();
    const res = await h.req('/.well-known/oauth-authorization-server');
    expect(res.status).toBe(200);
    const m = (await res.json()) as Record<string, unknown>;
    expect(m).toMatchObject({
      authorization_endpoint: `${ISSUER}/oauth/authorize`,
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: false,
      code_challenge_methods_supported: ['S256'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      issuer: ISSUER,
      jwks_uri: `${ISSUER}/.well-known/jwks.json`,
      registration_endpoint: `${ISSUER}/oauth/register`,
      response_types_supported: ['code'],
      revocation_endpoint: `${ISSUER}/oauth/revoke`,
      revocation_endpoint_auth_methods_supported: ['none'],
      token_endpoint: `${ISSUER}/oauth/token`,
      token_endpoint_auth_methods_supported: ['none'],
    });
  });

  it('sets security headers and does not mark metadata no-store', async () => {
    const h = await makeHarness();
    const res = await h.req('/.well-known/oauth-authorization-server');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
  });
});

describe('JWKS', () => {
  it('publishes the current key by kid, public members only', async () => {
    const h = await makeHarness();
    const res = await h.req('/.well-known/jwks.json');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    const { keys } = (await res.json()) as { keys: Array<Record<string, string>> };
    expect(keys).toHaveLength(1);
    expect(keys[0]).toEqual({
      alg: 'EdDSA',
      crv: 'Ed25519',
      kid: h.deps.keyPair.kid,
      kty: 'OKP',
      use: 'sig',
      x: expect.any(String),
    });
    expect(JSON.stringify(keys)).not.toContain('"d"');
  });

  it('includes retired keys and the kid on a signed token matches a published key', async () => {
    const retired = await loadPublicKey((await makePemPair()).publicPem);
    const h = await makeHarness();
    h.deps.publicKeys = [h.deps.keyPair, retired];
    const { keys } = (await (await h.req('/.well-known/jwks.json')).json()) as {
      keys: Array<{ kid: string }>;
    };
    expect(keys.map((k) => k.kid)).toEqual([h.deps.keyPair.kid, retired.kid]);

    const signed = await signMcpAccessToken(h.deps.keyPair, {
      aud: RESOURCE,
      client_id: 'c',
      fam: 'f',
      iss: ISSUER,
      scope: 'me:read',
      sub: 'u',
    });
    const header = JSON.parse(atob(signed.token.split('.')[0] as string)) as { kid: string };
    expect(keys.map((k) => k.kid)).toContain(header.kid);
  });
});
