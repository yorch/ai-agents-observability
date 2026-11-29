import { configureQueries, getAllRunsPrisma, getPrisma } from '@ai-agents-observability/queries/db';
import { setPriceSource } from '@ai-agents-observability/queries/price-source';
import { getS3Client, streamTranscript } from '@ai-agents-observability/queries/s3';

import { createApp } from './app';
import { loadConfig } from './config';
import { startOAuthGc } from './gc';
import { createLogger } from './lib/logger';
import { createIngestPriceSource } from './lib/price-source';
import { configureOAuth, createRateLimiter, loadOAuthKeys } from './oauth';
import { configureMcp, mcpSessions } from './server';
import { createBucketProbe } from './server/readyz';
import { defaultRegistry, registerAllTools } from './tools/registry';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({
    level: config.log_level,
    pretty: config.node_env !== 'production',
  });

  // The one shared Prisma client (one pool, `run_kind` guard). The OAuth routes, the
  // GC and the MCP server all use it; apps/mcp never builds a client of its own.
  configureQueries({
    client: { max: config.mcp_db_pool_max, statementTimeoutMs: config.mcp_db_statement_timeout_ms },
    databaseUrl: config.database_url,
  });
  setPriceSource(createIngestPriceSource(config.ingest_url));
  const db = getPrisma();

  const s3 = getS3Client({
    s3AccessKeyId: config.s3_access_key_id,
    s3Bucket: config.s3_bucket,
    s3Endpoint: config.s3_endpoint,
    s3Region: config.s3_region,
    s3SecretAccessKey: config.s3_secret_access_key,
  });

  const keys = await loadOAuthKeys(config);
  const limiter = createRateLimiter();

  configureOAuth({
    config,
    db,
    keyPair: keys.keyPair,
    limiter,
    logger,
    publicKeys: keys.publicKeys,
  });
  startOAuthGc(db as never, logger);

  configureMcp({
    // run-kind-exempt: hands tools the unguarded client for owner checks that must see CI/eval
    // runs; every call site names its reason (McpDeps.allRunsDb).
    allRunsDb: (reason) => getAllRunsPrisma(reason),
    config,
    db,
    ensureTools: () => registerAllTools(defaultRegistry),
    limiter,
    logger,
    openTranscript: (key) => streamTranscript(s3, { s3Bucket: config.s3_bucket }, key),
    publicKeys: keys.publicKeys,
    registry: defaultRegistry,
  });
  await registerAllTools(defaultRegistry);

  // Like ingest: prove the transcript bucket is reachable at boot, so a bad endpoint or
  // credential is a startup failure rather than a first-request one.
  try {
    await createBucketProbe(config)();
  } catch (err) {
    logger.fatal({ bucket: config.s3_bucket, err }, 'S3 bucket is not reachable');
    process.exit(1);
  }

  const app = createApp(config, logger);

  const server = Bun.serve({
    fetch: app.fetch,
    // SSE streams idle between keep-alive frames (15 s); Bun's default 10 s idle
    // timeout would cut them.
    idleTimeout: 60,
    port: config.port,
  });

  logger.info({ port: config.port, version: config.git_sha }, 'mcp service started');

  process.on('SIGTERM', () => {
    logger.info('SIGTERM received, starting graceful shutdown');

    server.stop(false);
    void mcpSessions.closeAll();

    const timeout = setTimeout(() => {
      logger.warn('graceful shutdown timeout exceeded, forcing exit');
      process.exit(1);
    }, 10_000);

    timeout.unref();
  });
}

main().catch((err) => {
  // loadConfig() and key loading fail loud: a bad deployment must not limp along.
  console.error(err);
  process.exit(1);
});
