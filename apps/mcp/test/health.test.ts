import pino from 'pino';
import { describe, expect, it } from 'vitest';

import { createApp } from '../src/app';
import { type Config, loadConfig } from '../src/config';

const logger = pino({ level: 'silent' });

function makeConfig(): Config {
  return loadConfig({
    DATABASE_URL: 'postgresql://test:test@localhost:5432/test',
    GIT_SHA: 'abc1234',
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

describe('GET /health', () => {
  it('returns 200 with ok:true, the build version and an uptime', async () => {
    const app = createApp(makeConfig(), logger);
    const res = await app.request('/health');

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; version: string; uptime_s: number };
    expect(body.ok).toBe(true);
    expect(body.version).toBe('abc1234');
    expect(typeof body.uptime_s).toBe('number');
  });

  it('is public: no Authorization header is needed', async () => {
    const app = createApp(makeConfig(), logger);
    const res = await app.request('/health', { headers: {} });

    expect(res.status).toBe(200);
  });

  it('serves /readyz from injected probes and does not expose /metrics', async () => {
    const app = createApp(makeConfig(), logger, {
      probes: { db: async () => undefined, s3: async () => undefined },
    });

    expect((await app.request('/readyz')).status).toBe(200);
    expect((await app.request('/metrics')).status).toBe(404);
  });

  it('mounts the oauth and server seams; /mcp is 503 until configureMcp() runs', async () => {
    const app = createApp(makeConfig(), logger);

    expect((await app.request('/oauth/token')).status).toBe(404);
    expect((await app.request('/mcp')).status).toBe(503);
  });
});
