import pino from 'pino';
import { afterEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app';
import { type Config, loadConfig } from '../../src/config';
import { configureOAuth, resetOAuthConfiguration } from '../../src/oauth';
import { makeHarness } from './harness';

function config(): Config {
  return loadConfig({
    DATABASE_URL: 'postgresql://test:test@localhost:5432/test',
    INGEST_URL: 'http://ingest:4000',
    MCP_HMAC_KEY: 'x'.repeat(32),
    MCP_JWT_ED25519_PRIVATE_KEY: 'private',
    MCP_JWT_ED25519_PUBLIC_KEY: 'public',
    MCP_PUBLIC_URL: 'https://mcp.example.com',
    S3_ACCESS_KEY_ID: 'key',
    S3_BUCKET: 'transcripts',
    S3_ENDPOINT: 'http://object-store:9000',
    S3_SECRET_ACCESS_KEY: 'secret-secret-secret',
    TRUSTED_PROXY_COUNT: '1',
    WEB_PUBLIC_URL: 'https://observability.example.com',
  });
}

describe('oauthRoutes seam', () => {
  afterEach(() => resetOAuthConfiguration());

  it('is mounted by createApp unchanged and uses configureOAuth() dependencies', async () => {
    const h = await makeHarness();
    configureOAuth(h.deps);
    const app = createApp(config(), pino({ level: 'silent' }));
    const res = await app.request('/.well-known/oauth-authorization-server');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { issuer: string }).issuer).toBe('https://mcp.example.com');
    expect((await app.request('/health')).status).toBe(200);
  });

  it('does not touch /health or /mcp responses with OAuth headers', async () => {
    const h = await makeHarness();
    configureOAuth(h.deps);
    const app = createApp(config(), pino({ level: 'silent' }));
    const res = await app.request('/health');
    expect(res.headers.get('x-frame-options')).toBeNull();
  });

  it('answers an opaque 500 when dependencies cannot be built, and retries next time', async () => {
    resetOAuthConfiguration();
    const prev = { ...process.env };
    for (const k of Object.keys(process.env)) {
      if (k.startsWith('MCP_') || k === 'DATABASE_URL') {
        delete process.env[k];
      }
    }
    try {
      const app = createApp(config(), pino({ level: 'silent' }));
      const res = await app.request('/.well-known/jwks.json');
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ error: 'server_error' });
      const h = await makeHarness();
      configureOAuth(h.deps);
      expect((await app.request('/.well-known/jwks.json')).status).toBe(200);
    } finally {
      Object.assign(process.env, prev);
    }
  });
});
