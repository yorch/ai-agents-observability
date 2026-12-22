import type { McpPublicKey } from '@ai-agents-observability/auth/server';
import type { PrismaClient } from '@ai-agents-observability/db';

import type { Config } from '../config';
import { type CursorCodec, createCursorCodec } from '../lib/cursor';
import type { McpLogger } from '../lib/logger';
import type { RateLimiter } from '../lib/rate-limit';
import { defaultRegistry, type ToolRegistry } from '../tools/registry';

/** The slice of `Config` the MCP server core reads. */
export type McpConfig = Pick<
  Config,
  | 'git_sha'
  | 'github_allowed_org'
  | 'mcp_allowed_origins'
  | 'mcp_hmac_key'
  | 'mcp_public_url'
  | 'mcp_rate_initialize_per_min_user'
  | 'mcp_rate_ipv6_prefix_ceiling_multiplier'
  | 'mcp_rate_protocol_per_min_user'
  | 'mcp_rate_tool_calls_per_min_user'
  | 'mcp_rate_tool_expensive_per_min_user'
  | 'mcp_rate_tool_writes_per_min_user'
  | 'mcp_rate_transcript_bytes_per_10min_user'
  | 'mcp_rate_unauth_mcp_per_min_ip'
  | 'org_max_retention_days'
  | 'transcript_retention_days'
  | 'trusted_proxy_count'
  | 'web_public_url'
>;

export type McpDeps = {
  config: McpConfig;
  /**
   * The guarded (interactive-only) client. apps/mcp only ever obtains a client through
   * `@ai-agents-observability/queries/db`; index.ts passes `getPrisma()`.
   */
  db: PrismaClient;
  /** The unguarded client for owner checks that must see CI/eval runs; reason mandatory. */
  allRunsDb(reason: string): PrismaClient;
  /** Current plus retired public keys: what verification accepts. */
  publicKeys: McpPublicKey[];
  limiter: RateLimiter;
  logger: McpLogger;
  registry: ToolRegistry;
  /** Loads the tool groups on first use (default: nothing, the registry is already filled). */
  ensureTools?: () => Promise<void>;
  /**
   * Opens a transcript object by key as decompressed NDJSON. index.ts supplies the S3-backed
   * one; tests supply a fake. Absent means transcript reads are unavailable.
   */
  openTranscript?: (key: string) => Promise<ReadableStream<Uint8Array>>;
  /** Test clock. */
  now?: () => Date;
  /** Built from `config.mcp_hmac_key` when omitted. */
  cursors?: CursorCodec;
};

export type ResolvedMcpDeps = McpDeps & { cursors: CursorCodec; now: () => Date };

export function issuerOf(config: Pick<McpConfig, 'mcp_public_url'>): string {
  return config.mcp_public_url;
}

/** Canonical resource (RFC 8707) and the `aud` of every access token. */
export function resourceOf(config: Pick<McpConfig, 'mcp_public_url'>): string {
  return `${config.mcp_public_url}/mcp`;
}

export function resolveDeps(deps: McpDeps): ResolvedMcpDeps {
  return {
    ...deps,
    cursors: deps.cursors ?? createCursorCodec(deps.config.mcp_hmac_key),
    now: deps.now ?? (() => new Date()),
  };
}

let configured: Promise<McpDeps> | null = null;

/** Supply the server's dependencies (index.ts, after the shared Prisma client exists). */
export function configureMcp(deps: McpDeps | Promise<McpDeps>): void {
  configured = Promise.resolve(deps);
}

export function resetMcpConfiguration(): void {
  configured = null;
}

/** Resolve configured dependencies; rejects when `configureMcp` was never called. */
export function resolveConfiguredDeps(): Promise<McpDeps> {
  if (!configured) {
    return Promise.reject(new Error('mcp server is not configured'));
  }
  return configured;
}

export { defaultRegistry };
