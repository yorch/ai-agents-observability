import { describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config';

/** The smallest environment that boots: every required key, nothing optional. */
function minimalEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/ai_agents_observability',
    INGEST_URL: 'http://ingest:4000',
    MCP_HMAC_KEY: 'x'.repeat(32),
    MCP_JWT_ED25519_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----test',
    MCP_JWT_ED25519_PUBLIC_KEY: '-----BEGIN PUBLIC KEY-----test',
    MCP_PUBLIC_URL: 'https://mcp.example.com',
    S3_ACCESS_KEY_ID: 'key',
    S3_BUCKET: 'transcripts',
    S3_ENDPOINT: 'http://object-store:9000',
    S3_SECRET_ACCESS_KEY: 'secret-secret-secret',
    TRUSTED_PROXY_COUNT: '1',
    WEB_PUBLIC_URL: 'https://observability.example.com',
    ...overrides,
  };
}

describe('loadConfig', () => {
  it('parses a minimal environment and applies defaults', () => {
    const config = loadConfig(minimalEnv());

    expect(config.port).toBe(5000);
    expect(config.log_level).toBe('info');
    expect(config.node_env).toBe('development');
    expect(config.git_sha).toBe('dev');
    expect(config.trusted_proxy_count).toBe(1);
    expect(config.mcp_db_pool_max).toBe(10);
    expect(config.mcp_db_statement_timeout_ms).toBe(15_000);
    expect(config.mcp_jwt_retired_public_keys).toEqual([]);
    expect(config.mcp_allowed_origins).toEqual([]);
    expect(config.s3_region).toBe('us-east-1');
    expect(config.s3_force_path_style).toBe(true);
    expect(config.mcp_rate_ipv6_prefix_ceiling_multiplier).toBe(8);
    expect(config.mcp_rate_tool_calls_per_min_user).toBe(120);
    expect(config.mcp_rate_transcript_bytes_per_10min_user).toBe(5 * 1024 * 1024);
  });

  it('reads the public URLs and the signing keypair exactly as given', () => {
    const config = loadConfig(minimalEnv());

    expect(config.mcp_public_url).toBe('https://mcp.example.com');
    expect(config.web_public_url).toBe('https://observability.example.com');
    expect(config.mcp_jwt_ed25519_private_key).toBe('-----BEGIN PRIVATE KEY-----test');
    expect(config.mcp_jwt_ed25519_public_key).toBe('-----BEGIN PUBLIC KEY-----test');
  });

  it('requires TRUSTED_PROXY_COUNT with no default', () => {
    expect(() => loadConfig(minimalEnv({ TRUSTED_PROXY_COUNT: undefined }))).toThrow(
      /trusted_proxy_count: TRUSTED_PROXY_COUNT is required/,
    );
  });

  it('accepts TRUSTED_PROXY_COUNT=0 and rejects non-integers', () => {
    expect(loadConfig(minimalEnv({ TRUSTED_PROXY_COUNT: '0' })).trusted_proxy_count).toBe(0);
    expect(() => loadConfig(minimalEnv({ TRUSTED_PROXY_COUNT: '-1' }))).toThrow(
      /trusted_proxy_count/,
    );
    expect(() => loadConfig(minimalEnv({ TRUSTED_PROXY_COUNT: '1.5' }))).toThrow(
      /trusted_proxy_count/,
    );
  });

  it('fails loud on each missing required key and lists them all', () => {
    let message = '';
    try {
      loadConfig({ NODE_ENV: 'development', PORT: '5000', TRUSTED_PROXY_COUNT: '1' });
    } catch (err) {
      message = (err as Error).message;
    }

    expect(message).toMatch(/^Invalid apps\/mcp configuration:/);
    for (const key of [
      'database_url',
      'mcp_public_url',
      'mcp_jwt_ed25519_private_key',
      'mcp_jwt_ed25519_public_key',
      'mcp_hmac_key',
      'ingest_url',
      'web_public_url',
    ]) {
      expect(message).toContain(`  - ${key}:`);
    }
  });

  it('rejects a short HMAC root key', () => {
    expect(() => loadConfig(minimalEnv({ MCP_HMAC_KEY: 'too-short' }))).toThrow(
      /mcp_hmac_key: MCP_HMAC_KEY must be at least 32 characters/,
    );
  });

  it('rejects a trailing slash on the public URLs, because clients compare the issuer exactly', () => {
    expect(() => loadConfig(minimalEnv({ MCP_PUBLIC_URL: 'https://mcp.example.com/' }))).toThrow(
      /MCP_PUBLIC_URL must not end with a slash/,
    );
    expect(() => loadConfig(minimalEnv({ WEB_PUBLIC_URL: 'https://web.example.com/' }))).toThrow(
      /WEB_PUBLIC_URL must not end with a slash/,
    );
  });

  it('requires https for MCP_PUBLIC_URL in production but allows http locally', () => {
    expect(() =>
      loadConfig(minimalEnv({ MCP_PUBLIC_URL: 'http://mcp.example.com', NODE_ENV: 'production' })),
    ).toThrow(/mcp_public_url: must be https:\/\/ when NODE_ENV=production/);
    expect(
      loadConfig(minimalEnv({ MCP_PUBLIC_URL: 'http://localhost:5000', NODE_ENV: 'development' }))
        .mcp_public_url,
    ).toBe('http://localhost:5000');
  });

  it('parses retired public keys from a JSON array', () => {
    const retired = JSON.stringify([{ kid: 'old-1', pem: '-----BEGIN PUBLIC KEY-----old' }]);
    const config = loadConfig(minimalEnv({ MCP_JWT_RETIRED_PUBLIC_KEYS: retired }));

    expect(config.mcp_jwt_retired_public_keys).toEqual([
      { kid: 'old-1', pem: '-----BEGIN PUBLIC KEY-----old' },
    ]);
  });

  it('rejects retired public keys that are not JSON or not {kid, pem} objects', () => {
    expect(() => loadConfig(minimalEnv({ MCP_JWT_RETIRED_PUBLIC_KEYS: '{not json' }))).toThrow(
      /MCP_JWT_RETIRED_PUBLIC_KEYS must be a JSON array/,
    );
    expect(() =>
      loadConfig(minimalEnv({ MCP_JWT_RETIRED_PUBLIC_KEYS: '[{"kid":"only-kid"}]' })),
    ).toThrow(/mcp_jwt_retired_public_keys/);
  });

  it('splits MCP_ALLOWED_ORIGINS on commas and trims whitespace', () => {
    const config = loadConfig(
      minimalEnv({ MCP_ALLOWED_ORIGINS: ' https://a.example.com, https://b.example.com ' }),
    );

    expect(config.mcp_allowed_origins).toEqual(['https://a.example.com', 'https://b.example.com']);
  });

  it('reads optional rate-limit overrides', () => {
    const config = loadConfig(minimalEnv({ MCP_RATE_TOKEN_PER_MIN_IP: '7' }));

    expect(config.mcp_rate_token_per_min_ip).toBe(7);
  });

  it('reads and validates the IPv6 /48 ceiling multiplier', () => {
    const config = loadConfig(minimalEnv({ MCP_RATE_IPV6_PREFIX_CEILING_MULTIPLIER: '16' }));
    expect(config.mcp_rate_ipv6_prefix_ceiling_multiplier).toBe(16);
    for (const bad of ['0', '-1', '1.5', 'abc', '5000']) {
      expect(() =>
        loadConfig(minimalEnv({ MCP_RATE_IPV6_PREFIX_CEILING_MULTIPLIER: bad })),
      ).toThrow();
    }
  });
});
