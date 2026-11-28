import {
  loadKeyPair,
  loadPublicKey,
  type McpKeyPair,
  type McpPublicKey,
} from '@ai-agents-observability/auth/server';
import { createClient } from '@ai-agents-observability/db';
import type { DbClient } from '@ai-agents-observability/oauth';
import pino, { type Logger } from 'pino';

import type { Config } from '../config';
import { startOAuthGc } from '../gc';
import { InMemoryRateLimiter, type RateLimiter } from '../lib/rate-limit';

/** The slice of `Config` the OAuth surface reads. */
export type OAuthConfig = Pick<
  Config,
  | 'github_allowed_org'
  | 'mcp_allowed_origins'
  | 'mcp_public_url'
  | 'mcp_rate_authorize_per_min_ip'
  | 'mcp_rate_register_per_hour_ip'
  | 'mcp_rate_token_failures_per_15min'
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
  logger: Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;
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
 * Resolve the dependencies. When nothing was configured, build them from the
 * environment through `loadConfig()` (the only module that reads process.env) on
 * first use, so the seam in app.ts needs no arguments. A failed build is not
 * cached: the next request retries.
 */
export function resolveOAuthDeps(): Promise<OAuthDeps> {
  if (!configured) {
    const attempt = buildDefaultDeps();
    configured = attempt;
    attempt.catch(() => {
      if (configured === attempt) {
        configured = null;
      }
    });
  }
  return configured;
}

async function buildDefaultDeps(): Promise<OAuthDeps> {
  const { loadConfig } = await import('../config');
  const config = loadConfig();
  const logger = pino({
    level: config.log_level,
    redact: {
      censor: '[redacted]',
      paths: [
        'authorization',
        'code',
        'refresh_token',
        'code_verifier',
        'confirm_token',
        'req.headers.authorization',
      ],
    },
  });
  const db = createClient(config.database_url);
  const keys = await loadOAuthKeys(config);
  startOAuthGc(db as never, logger);
  return {
    config,
    db,
    keyPair: keys.keyPair,
    limiter: createRateLimiter(),
    logger,
    publicKeys: keys.publicKeys,
  };
}
