import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { Hono } from 'hono';

import type { Config } from '../config';

/**
 * `/readyz`: Postgres and S3 reachability (docs/mcp/DESIGN.md section 7). Internal:
 * it is deliberately NOT in the public ingress allowlist, because it touches the
 * database and the object store. `/health` stays the dependency-free liveness path.
 *
 * Responses carry only "ok"/"fail" per dependency; error text can name hosts and
 * credentials and never leaves the process.
 */

export type ReadinessProbes = {
  db(): Promise<void>;
  s3(): Promise<void>;
};

export const PROBE_TIMEOUT_MS = 3_000;

type S3Config = Pick<
  Config,
  | 's3_access_key_id'
  | 's3_bucket'
  | 's3_endpoint'
  | 's3_force_path_style'
  | 's3_region'
  | 's3_secret_access_key'
>;

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('probe timed out')), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** HeadBucket against the configured bucket. Used by `/readyz` and once at boot. */
export function createBucketProbe(config: S3Config): () => Promise<void> {
  let client: S3Client | null = null;
  return async () => {
    client ??= new S3Client({
      credentials: {
        accessKeyId: config.s3_access_key_id,
        secretAccessKey: config.s3_secret_access_key,
      },
      endpoint: config.s3_endpoint,
      forcePathStyle: config.s3_force_path_style,
      region: config.s3_region,
    });
    await client.send(new HeadBucketCommand({ Bucket: config.s3_bucket }), {
      abortSignal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  };
}

export function createDefaultProbes(
  config: S3Config,
  db: () => { $queryRaw: (q: TemplateStringsArray) => Promise<unknown> },
): ReadinessProbes {
  return {
    db: async () => {
      await db().$queryRaw`SELECT 1`;
    },
    s3: createBucketProbe(config),
  };
}

export function readyzRoutes(probes: ReadinessProbes, timeoutMs: number = PROBE_TIMEOUT_MS): Hono {
  const app = new Hono();
  app.get('/readyz', async (c) => {
    const run = async (probe: () => Promise<void>): Promise<'ok' | 'fail'> => {
      try {
        await withTimeout(probe(), timeoutMs);
        return 'ok';
      } catch {
        return 'fail';
      }
    };
    const [db, s3] = await Promise.all([run(probes.db), run(probes.s3)]);
    const ok = db === 'ok' && s3 === 'ok';
    return c.json({ checks: { db, s3 }, ok }, ok ? 200 : 503, { 'Cache-Control': 'no-store' });
  });
  return app;
}
