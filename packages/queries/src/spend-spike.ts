import { Prisma, type PrismaClient } from '@ai-agents-observability/db';
import {
  detectSpendSpike,
  type SpendSpike,
  spendSpikeRange,
} from '@ai-agents-observability/schemas';

/** Whether org spend is spiking now. The alert engine and the org dashboard both call this. */
export async function getSpendSpike(
  db: { $queryRaw: PrismaClient['$queryRaw'] },
  now = new Date(),
): Promise<SpendSpike | null> {
  const { end, start } = spendSpikeRange(now);
  const daily = await db.$queryRaw<{ cost: number; day: string }[]>(Prisma.sql`
    SELECT (s.started_at AT TIME ZONE 'UTC')::date::text AS day,
           COALESCE(SUM(s.total_cost_usd), 0)::float8    AS cost
    FROM interactive_sessions s
    JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
    LEFT JOIN visibility_policies vp ON vp.user_id = u.id
    WHERE s.started_at >= ${start} AND s.started_at < ${end}
      AND COALESCE(vp.share_metadata_with_org, true) = true
    GROUP BY 1
  `);
  return detectSpendSpike(daily, now);
}
