import {
  commaSeparatedList,
  DEFAULT_ORG_MAX_RETENTION_DAYS,
  DEFAULT_TRANSCRIPT_RETENTION_DAYS,
} from '@ai-agents-observability/schemas';
import { z } from 'zod';

/**
 * The ONLY module in apps/mcp that reads process.env. Every other module takes
 * its settings from the `Config` this returns. A missing or malformed required
 * value is a startup failure (loadConfig throws), never a runtime crash.
 *
 * The complete key set is declared here up front (docs/mcp/DESIGN.md section 7)
 * so the OAuth and server-core tasks do not each grow their own env reads.
 */

const noTrailingSlash = (value: string) => !value.endsWith('/');

const RetiredPublicKeysSchema = z.array(
  z.object({
    kid: z.string().min(1),
    pem: z.string().min(1),
  }),
);

const ConfigSchema = z.object({
  // ── Database ───────────────────────────────────────────────────────────────
  // Postgres connection string. The per-connection statement timeout is applied as a
  // pool option from `MCP_DB_STATEMENT_TIMEOUT_MS` below; it does not need to be (and
  // should not be) repeated as an `options=-c statement_timeout=...` URL parameter.
  database_url: z.string().min(1),
  // ── Service ────────────────────────────────────────────────────────────────
  git_sha: z.string().default('dev'),
  // Optional single-org gate (also caps refresh-token lifetime to 30 days).
  github_allowed_org: z.string().optional(),

  // ── Upstream services ──────────────────────────────────────────────────────
  ingest_url: z.url(),
  log_level: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
  // Browser origins allowed on /mcp (comma-separated). Unset means none.
  mcp_allowed_origins: commaSeparatedList,
  mcp_db_pool_max: z.coerce.number().int().min(1).max(100).default(10),
  // Per-connection statement_timeout in ms (design 4.5: reads 15 s).
  mcp_db_statement_timeout_ms: z.coerce.number().int().min(1000).max(300_000).default(15_000),
  // Root secret for HKDF-derived purpose keys (the cursor HMAC uses the "cursor"
  // domain string). Never used directly for signing.
  mcp_hmac_key: z.string().min(32, 'MCP_HMAC_KEY must be at least 32 characters'),

  // ── Tokens and secrets ─────────────────────────────────────────────────────
  // Ed25519 keypair used to sign access tokens (PEM, PKCS8 private / SPKI public).
  // Only this service holds the private key; web never receives it.
  mcp_jwt_ed25519_private_key: z.string().min(1),
  mcp_jwt_ed25519_public_key: z.string().min(1),
  // Previously active public keys kept in JWKS until every token they signed has
  // expired. JSON array of {kid, pem}; unset means none.
  mcp_jwt_retired_public_keys: z
    .string()
    .optional()
    .transform((raw, ctx) => {
      if (raw === undefined || raw.trim() === '') {
        return [];
      }
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        ctx.addIssue({
          code: 'custom',
          message: 'MCP_JWT_RETIRED_PUBLIC_KEYS must be a JSON array of {kid, pem} objects',
        });
        return z.NEVER;
      }
    })
    .pipe(RetiredPublicKeysSchema),

  // ── Public identity ────────────────────────────────────────────────────────
  // Issuer is MCP_PUBLIC_URL; the canonical resource is `${MCP_PUBLIC_URL}/mcp`.
  // Clients compare these byte-for-byte, so no trailing slash is allowed.
  mcp_public_url: z.url().refine(noTrailingSlash, 'MCP_PUBLIC_URL must not end with a slash'),
  mcp_rate_authorize_per_min_ip: z.coerce.number().int().min(1).default(60),
  mcp_rate_initialize_per_min_user: z.coerce.number().int().min(1).default(20),

  // ── Rate limits (per process; see docs/mcp/DESIGN.md section 1.8) ──────────
  // An IPv6 /48 may spend this many times one /64's budget before everyone in it is limited.
  mcp_rate_ipv6_prefix_ceiling_multiplier: z.coerce.number().int().min(1).max(1024).default(8),
  mcp_rate_protocol_per_min_user: z.coerce.number().int().min(1).default(600),
  mcp_rate_register_per_hour_ip: z.coerce.number().int().min(1).default(10),
  mcp_rate_token_failures_per_15min: z.coerce.number().int().min(1).default(20),
  mcp_rate_token_failures_per_15min_ip: z.coerce.number().int().min(1).default(200),
  mcp_rate_token_per_min_client: z.coerce.number().int().min(1).default(10),
  mcp_rate_token_per_min_ip: z.coerce.number().int().min(1).default(30),
  mcp_rate_tool_calls_per_min_user: z.coerce.number().int().min(1).default(120),
  mcp_rate_tool_expensive_per_min_user: z.coerce.number().int().min(1).default(20),
  mcp_rate_tool_writes_per_min_user: z.coerce.number().int().min(1).default(30),
  mcp_rate_transcript_bytes_per_10min_user: z.coerce
    .number()
    .int()
    .min(1)
    .default(5 * 1024 * 1024),
  mcp_rate_unauth_mcp_per_min_ip: z.coerce.number().int().min(1).default(60),
  node_env: z.enum(['development', 'production', 'test']).default('development'),
  // The two retention settings belong to ingest, which enforces them. As in apps/web, they are
  // read here only to say what a change would delete, so a bad one must not stop the boot.
  org_max_retention_days: z.coerce
    .number()
    .int()
    .min(1)
    .default(DEFAULT_ORG_MAX_RETENTION_DAYS)
    .catch(DEFAULT_ORG_MAX_RETENTION_DAYS),
  port: z.coerce.number().int().min(1).max(65535).default(5000),

  // ── Transcript reads (read-only S3 credentials preferred) ──────────────────
  s3_access_key_id: z.string().min(1),
  s3_bucket: z.string().min(1),
  s3_endpoint: z.url(),
  s3_force_path_style: z
    .string()
    .optional()
    .transform((v) => v !== 'false' && v !== '0')
    .default(true),
  s3_region: z.string().default('us-east-1'),
  s3_secret_access_key: z.string().min(1),

  transcript_retention_days: z.coerce
    .number()
    .int()
    .min(0)
    .default(DEFAULT_TRANSCRIPT_RETENTION_DAYS)
    .catch(DEFAULT_TRANSCRIPT_RETENTION_DAYS),

  // ── Network trust ──────────────────────────────────────────────────────────
  // Number of reverse proxies in front of this service. REQUIRED: there is no
  // default, because 0 would put every client behind one IP and turn the per-IP
  // limits into global ones. Compose and helm set 1 behind Traefik.
  trusted_proxy_count: z
    .string({ error: 'TRUSTED_PROXY_COUNT is required (integer >= 0; 1 behind Traefik)' })
    .regex(/^(0|[1-9]\d*)$/, 'TRUSTED_PROXY_COUNT must be an integer >= 0')
    .transform(Number),
  // The consent, login and approval UI lives in apps/web on its own hostname.
  web_public_url: z.url().refine(noTrailingSlash, 'WEB_PUBLIC_URL must not end with a slash'),
});

export type Config = z.infer<typeof ConfigSchema>;

/**
 * Parse settings from `env` (defaults to process.env). Throws with every issue
 * listed, so a misconfigured deployment fails at boot with the full picture.
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const result = ConfigSchema.safeParse({
    database_url: env.DATABASE_URL,
    // `||`, not `??`: the production env file ships `GIT_SHA=` blank, and an empty string
    // is not nullish, so the image's own COMMIT_HASH (baked by the Dockerfile) never showed.
    git_sha: env.GIT_SHA || env.COMMIT_SHA || env.COMMIT_HASH || undefined,
    github_allowed_org: env.GITHUB_ALLOWED_ORG,
    ingest_url: env.INGEST_URL,
    log_level: env.LOG_LEVEL,
    mcp_allowed_origins: env.MCP_ALLOWED_ORIGINS,
    mcp_db_pool_max: env.MCP_DB_POOL_MAX,
    mcp_db_statement_timeout_ms: env.MCP_DB_STATEMENT_TIMEOUT_MS,
    mcp_hmac_key: env.MCP_HMAC_KEY,
    mcp_jwt_ed25519_private_key: env.MCP_JWT_ED25519_PRIVATE_KEY,
    mcp_jwt_ed25519_public_key: env.MCP_JWT_ED25519_PUBLIC_KEY,
    mcp_jwt_retired_public_keys: env.MCP_JWT_RETIRED_PUBLIC_KEYS,
    mcp_public_url: env.MCP_PUBLIC_URL,
    mcp_rate_authorize_per_min_ip: env.MCP_RATE_AUTHORIZE_PER_MIN_IP,
    mcp_rate_initialize_per_min_user: env.MCP_RATE_INITIALIZE_PER_MIN_USER,
    mcp_rate_ipv6_prefix_ceiling_multiplier: env.MCP_RATE_IPV6_PREFIX_CEILING_MULTIPLIER,
    mcp_rate_protocol_per_min_user: env.MCP_RATE_PROTOCOL_PER_MIN_USER,
    mcp_rate_register_per_hour_ip: env.MCP_RATE_REGISTER_PER_HOUR_IP,
    mcp_rate_token_failures_per_15min: env.MCP_RATE_TOKEN_FAILURES_PER_15MIN,
    mcp_rate_token_failures_per_15min_ip: env.MCP_RATE_TOKEN_FAILURES_PER_15MIN_IP,
    mcp_rate_token_per_min_client: env.MCP_RATE_TOKEN_PER_MIN_CLIENT,
    mcp_rate_token_per_min_ip: env.MCP_RATE_TOKEN_PER_MIN_IP,
    mcp_rate_tool_calls_per_min_user: env.MCP_RATE_TOOL_CALLS_PER_MIN_USER,
    mcp_rate_tool_expensive_per_min_user: env.MCP_RATE_TOOL_EXPENSIVE_PER_MIN_USER,
    mcp_rate_tool_writes_per_min_user: env.MCP_RATE_TOOL_WRITES_PER_MIN_USER,
    mcp_rate_transcript_bytes_per_10min_user: env.MCP_RATE_TRANSCRIPT_BYTES_PER_10MIN_USER,
    mcp_rate_unauth_mcp_per_min_ip: env.MCP_RATE_UNAUTH_MCP_PER_MIN_IP,
    node_env: env.NODE_ENV,
    org_max_retention_days: env.ORG_MAX_RETENTION_DAYS,
    port: env.PORT,
    s3_access_key_id: env.S3_ACCESS_KEY_ID,
    s3_bucket: env.S3_BUCKET,
    s3_endpoint: env.S3_ENDPOINT,
    s3_force_path_style: env.S3_FORCE_PATH_STYLE,
    s3_region: env.S3_REGION,
    s3_secret_access_key: env.S3_SECRET_ACCESS_KEY,
    transcript_retention_days: env.TRANSCRIPT_RETENTION_DAYS,
    trusted_proxy_count: env.TRUSTED_PROXY_COUNT,
    web_public_url: env.WEB_PUBLIC_URL,
  });

  if (!result.success) {
    throw new Error(formatIssues(result.error.issues));
  }

  const config = result.data;
  if (config.node_env === 'production' && !config.mcp_public_url.startsWith('https://')) {
    throw new Error(
      formatIssues([
        { message: 'must be https:// when NODE_ENV=production', path: ['mcp_public_url'] },
      ]),
    );
  }
  return config;
}

function formatIssues(issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>): string {
  const lines = issues.map((issue) => {
    const key = issue.path.map(String).join('.') || '(root)';
    return `  - ${key}: ${issue.message}`;
  });
  return `Invalid apps/mcp configuration:\n${lines.join('\n')}`;
}
