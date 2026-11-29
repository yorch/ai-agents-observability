/**
 * Optional connection-pool settings for `createClient`. Every field is optional and
 * omitted means "the driver default", so existing callers (web, ingest) are unchanged.
 */
export type ClientOptions = {
  /** Maximum connections in the pg pool. */
  max?: number;
  /** Per-connection `statement_timeout` in milliseconds, applied to every statement. */
  statementTimeoutMs?: number;
};

export type PoolConfigShape = {
  connectionString: string;
  max?: number;
  statement_timeout?: number;
};

/** Build the `pg` pool config for a URL plus options; only defined options are set. */
export function buildPoolConfig(
  connectionString: string,
  opts: ClientOptions = {},
): PoolConfigShape {
  const config: PoolConfigShape = { connectionString };
  if (opts.max !== undefined) {
    config.max = opts.max;
  }
  if (opts.statementTimeoutMs !== undefined) {
    config.statement_timeout = opts.statementTimeoutMs;
  }
  return config;
}
