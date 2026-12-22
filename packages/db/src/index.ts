import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from './generated/client/client';
import { buildPoolConfig, type ClientOptions } from './pool-config';

export { isUniqueViolation } from './errors';
export { expiredTranscriptsSql } from './expired-transcripts';
export type * from './generated/client/client';
export * from './generated/client/enums';
export { getJiraProjectAllowlist, resetJiraProjectAllowlistCache } from './jira-projects';
export { lockActiveAdmins, stayingAdmins, wouldOrphanAdmins } from './org-admins';
export { buildPoolConfig, type ClientOptions } from './pool-config';
export {
  computePRRollup,
  countFailedChecks,
  FAILING_CHECK_CONCLUSIONS,
  findStalePRRollups,
  type RollupResult,
} from './pr-rollup';
export { findRepoByName, isSameRepoName, pickRepo, repoNameFilter } from './repo-identity';
export { type GuardedOperation, withInteractiveOnly } from './run-kind-client';
export { type ScoreUpsertRow, scoreUpsertSql } from './score-upsert';
export { applySqlMigrations } from './sql-migrate';
export {
  skillInvocationsSql,
  toolCallsSql,
  toolFailedSql,
  toolOutcomeKnownSql,
} from './tool-calls';
export { findUserForLogin, findUsersByEmail, normalizeEmail } from './user-email';
export { Prisma, PrismaClient };

export function createClient(connectionString: string, opts: ClientOptions = {}): PrismaClient {
  const adapter = new PrismaPg(buildPoolConfig(connectionString, opts));
  return new PrismaClient({ adapter });
}

const globalForPrisma = globalThis as unknown as { _prisma?: PrismaClient };

export const prisma: PrismaClient =
  globalForPrisma._prisma ?? createClient(process.env.DATABASE_URL as string);

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma._prisma = prisma;
}
