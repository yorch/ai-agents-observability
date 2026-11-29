import type { PrismaClient } from '@ai-agents-observability/db';
import {
  getAllRunsPrisma as queriesGetAllRunsPrisma,
  getPrisma as queriesGetPrisma,
} from '@ai-agents-observability/queries/db';

import './queries-config';

// Delegating shim. The accessors, the guard and the pool live in
// `packages/queries/src/db.ts`; this file only supplies the database URL.
// Configuration stays lazy (first access, not module load) so route modules can
// be imported without DATABASE_URL set at build time, and so vitest and
// `next build` page-data workers, which never run instrumentation, still work.
/** The client every dashboard read uses; scoped to `run_kind = 'INTERACTIVE'`. */
export function getPrisma(): PrismaClient {
  return queriesGetPrisma();
}

/**
 * The unguarded client, for reads that legitimately see every run. `reason` is
 * mandatory so the exemption is argued for at the call site.
 */
export function getAllRunsPrisma(reason: string): PrismaClient {
  return queriesGetAllRunsPrisma(reason);
}
