import {
  loadKeyPair,
  loadPublicKey,
  type McpKeyPair,
  type McpPublicKey,
} from '@ai-agents-observability/auth/server';
import type { DbClient } from '@ai-agents-observability/oauth';

import type { Config } from '../config';
import type { McpLogger } from '../lib/logger';
import { InMemoryRateLimiter, type RateLimiter } from '../lib/rate-limit';

/** The slice of `Config` the OAuth surface reads. */
export type OAuthConfig = Pick<
  Config,
  | 'github_allowed_org'
  | 'mcp_allowed_origins'
  | 'mcp_public_url'
  | 'mcp_rate_authorize_per_min_ip'
  | 'mcp_rate_ipv6_prefix_ceiling_multiplier'
  | 'mcp_rate_register_per_hour_ip'
  | 'mcp_rate_token_failures_per_15min'
  | 'mcp_rate_token_failures_per_15min_ip'
  | 'mcp_rate_token_per_min_client'
  | 'mcp_rate_token_per_min_ip'
  | 'trusted_proxy_count'
  | 'web_public_url'
>;

export type OAuthDeps = {
  config: OAuthConfig;
  db: DbClient;
  /** Current signing key. */
  keyPair: McpKeyPair;
  /** Current plus retired public keys: what JWKS publishes and verification accepts. */
  publicKeys: McpPublicKey[];
  limiter: RateLimiter;
  logger: Pick<McpLogger, 'info' | 'warn' | 'error' | 'debug'>;
  /** Test clock. */
  now?: () => Date;
};

/** Issuer identifier: MCP_PUBLIC_URL byte for byte. */
export function issuerOf(config: OAuthConfig): string {
  return config.mcp_public_url;
}

/** Canonical resource identifier (RFC 8707). */
export function resourceOf(config: OAuthConfig): string {
  return `${config.mcp_public_url}/mcp`;
}

/**
 * Load the signing key and every retired public key. A retired entry whose
 * declared `kid` is not the RFC 7638 thumbprint of its PEM is a rotation mistake
 * (JWKS would publish a kid the tokens do not carry), so it fails loudly.
 */
export async function loadOAuthKeys(
  config: Pick<Config, 'mcp_jwt_ed25519_private_key' | 'mcp_jwt_ed25519_public_key'> & {
    mcp_jwt_retired_public_keys: ReadonlyArray<{ kid: string; pem: string }>;
  },
): Promise<{ keyPair: McpKeyPair; publicKeys: McpPublicKey[] }> {
  const keyPair = await loadKeyPair({
    privatePem: config.mcp_jwt_ed25519_private_key,
    publicPem: config.mcp_jwt_ed25519_public_key,
  });
  const publicKeys: McpPublicKey[] = [keyPair];
  for (const retired of config.mcp_jwt_retired_public_keys) {
    const key = await loadPublicKey(retired.pem);
    if (key.kid !== retired.kid) {
      throw new Error(`MCP_JWT_RETIRED_PUBLIC_KEYS: kid ${retired.kid} does not match its PEM`);
    }
    if (!publicKeys.some((k) => k.kid === key.kid)) {
      publicKeys.push(key);
    }
  }
  return { keyPair, publicKeys };
}

export function createRateLimiter(): RateLimiter {
  return new InMemoryRateLimiter();
}

let configured: Promise<OAuthDeps> | null = null;

/**
 * Supply the dependencies explicitly (preferred once index.ts owns a database
 * handle). Replaces any earlier configuration or lazy default.
 */
export function configureOAuth(deps: OAuthDeps | Promise<OAuthDeps>): void {
  configured = Promise.resolve(deps);
}

/** Clear configuration (tests). */
export function resetOAuthConfiguration(): void {
  configured = null;
}

/**
 * Resolve the dependencies supplied by `configureOAuth()` (index.ts is the only wiring
 * point: it owns the database handle and the one redacting logger). There is no fallback:
 * a route hit before configuration fails with a clear error (answered as an opaque 500)
 * instead of silently building a second client and logger.
 */
export function resolveOAuthDeps(): Promise<OAuthDeps> {
  if (!configured) {
    return Promise.reject(
      new Error(
        'OAuth is not configured: configureOAuth() must be called at startup (src/index.ts).',
      ),
    );
  }
  return configured;
}
