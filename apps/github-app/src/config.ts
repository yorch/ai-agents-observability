import { commaSeparatedList } from '@ai-agents-observability/schemas';
import { z } from 'zod';
import { loadAppPrivateKey } from './lib/app-private-key';

// GITHUB_HOST is shared with apps/web and should be a full origin. Normalize
// legacy bare-host values by prepending https:// so older environments continue
// to pass this service's URL validation. The trailing slash goes too: the value
// is compared with and prefixed to other URLs.
export function normalizeHost(raw: string | undefined): string | undefined {
  if (!raw) {
    return raw;
  }
  const origin = raw.replace(/\/+$/, '');
  return /^https?:\/\//.test(origin) ? origin : `https://${origin}`;
}

const ConfigSchema = z.object({
  // When set, GET /admin/health requires a matching X-Admin-Secret header.
  // When unset, the admin endpoint is disabled (404) rather than leaking counters.
  admin_secret: z.string().min(1).optional(),
  // Commit→session correlation window: a default-branch commit is attributed to
  // a session when it lands within the session's activity window extended by
  // this many hours (devs routinely commit shortly after the session ends).
  commit_link_grace_hours: z.coerce.number().int().min(0).default(24),
  database_url: z.string().min(1),
  git_sha: z.string().default('dev'),
  github_app_id: z.coerce.number().int().positive(),
  // base64-encoded PEM private key. Parsed here so a bad key stops the boot: the
  // only other sign is a warning at each merge, with no comment and no SHA links.
  github_app_private_key_b64: z
    .string()
    .min(1)
    .refine(
      (value) => {
        try {
          loadAppPrivateKey(value);
          return true;
        } catch {
          return false;
        }
      },
      {
        message:
          'GITHUB_APP_PRIVATE_KEY must be the base64 of the .pem file GitHub generated (base64 -w0 private-key.pem)',
      },
    ),
  github_app_webhook_secret: z.string().min(1),
  github_host: z.string().url().default('https://github.com'),
  // Comma-separated Jira project codes (e.g. "PLAT,OBS") that key extraction
  // accepts, unioned with project keys learned by the ingest sync-jira job.
  // When both are empty, extraction accepts any key-shaped token.
  jira_project_keys: commaSeparatedList,
  log_level: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
  node_env: z.enum(['development', 'production', 'test']).default('development'),
  port: z.coerce.number().int().min(1).max(65535).default(4001),
  // Session↔PR backfill window: sessions starting up to this many days before
  // the PR opened are link candidates (P2-004 hardening).
  pr_link_lookback_days: z.coerce.number().int().min(1).default(7),
});

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(): Config {
  return ConfigSchema.parse({
    admin_secret: process.env.ADMIN_SECRET,
    commit_link_grace_hours: process.env.COMMIT_LINK_GRACE_HOURS,
    database_url: process.env.DATABASE_URL,
    git_sha: process.env.GIT_SHA ?? process.env.COMMIT_SHA,
    github_app_id: process.env.GITHUB_APP_ID,
    github_app_private_key_b64: process.env.GITHUB_APP_PRIVATE_KEY,
    github_app_webhook_secret: process.env.GITHUB_APP_WEBHOOK_SECRET,
    github_host: normalizeHost(process.env.GITHUB_HOST),
    jira_project_keys: process.env.JIRA_PROJECT_KEYS,
    log_level: process.env.LOG_LEVEL,
    node_env: process.env.NODE_ENV,
    port: process.env.GITHUB_APP_PORT,
    pr_link_lookback_days: process.env.PR_LINK_LOOKBACK_DAYS,
  });
}
