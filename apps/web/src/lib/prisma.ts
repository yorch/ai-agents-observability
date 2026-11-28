import type { PrismaClient } from '@ai-agents-observability/db';
import {
  configureQueries,
  getAllRunsPrisma as queriesGetAllRunsPrisma,
  getPrisma as queriesGetPrisma,
} from '@ai-agents-observability/queries/db';

import { requireEnv } from './env';

// Delegating shim. The accessors, the guard and the pool live in
// `packages/queries/src/db.ts`; this file only supplies the database URL.
// Configuration stays lazy (first access, not module load) so route modules can
// be imported without DATABASE_URL set at build time, and so vitest and
// `next build` page-data workers, which never run instrumentation, still work.
function configured(): void {
  configureQueries({ databaseUrl: requireEnv('DATABASE_URL') });
}

/** The client every dashboard read uses; scoped to `run_kind = 'INTERACTIVE'`. */
export function getPrisma(): PrismaClient {
  configured();
  return queriesGetPrisma();
}

/**
 * The unguarded client, for reads that legitimately see every run. `reason` is
 * mandatory so the exemption is argued for at the call site.
 */
export function getAllRunsPrisma(reason: string): PrismaClient {
  configured();
  return queriesGetAllRunsPrisma(reason);
}
