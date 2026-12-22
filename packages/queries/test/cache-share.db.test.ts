import { createClient, type PrismaClient, withInteractiveOnly } from '@ai-agents-observability/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { setQueriesDbForTesting } from '../src/db';
import { getUserCacheSummary } from '../src/insights-queries';
import { getOwnRecommendations } from '../src/me-read-queries';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

// SUM(bigint) is numeric in Postgres and arrives as a Decimal, on which `+`
// joins strings. A mock returning bigints hid that every share read 0.0%.
describe.skipIf(!RUN_DB_TESTS)('cache read share (real Postgres)', () => {
  let prisma: PrismaClient;
  const USER = '00000000-0000-4000-8000-0000cac4e001';
  const since = new Date(Date.now() - 86_400_000);

  beforeAll(async () => {
    prisma = createClient(DATABASE_URL as string);
    setQueriesDbForTesting(withInteractiveOnly(prisma), prisma);
    await prisma.session.deleteMany({ where: { userId: USER } });
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.user.create({ data: { displayName: 'Cache test', id: USER } });
    const at = new Date(Date.now() - 3_600_000);
    for (const n of [1, 2, 3]) {
      await prisma.session.create({
        data: {
          agentType: 'CLAUDE_CODE',
          cwd: '/tmp',
          lastEventAt: at,
          sessionId: `00000000-0000-4000-8000-0000cac4e01${n}`,
          startedAt: at,
          status: 'COMPLETED',
          totalCacheRead: 300_000n,
          totalInputTokens: 100_000n,
          userId: USER,
        },
      });
    }
  }, 60_000);

  afterAll(async () => {
    await prisma.session.deleteMany({ where: { userId: USER } });
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.$disconnect();
  });

  it('adds up as numbers', async () => {
    const s = await getUserCacheSummary(USER, since);
    expect(s.totalCacheReadTokens + s.totalInputTokens).toBe(1_200_000n);
  });

  it('gives no low-reuse advice at a 75% share', async () => {
    const recs = await getOwnRecommendations(USER, since);
    expect(recs.map((r) => r.id)).not.toContain('cache-efficiency');
  });
});
