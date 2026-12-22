import {
  Prisma,
  type PrismaClient,
  toolFailedSql,
  toolOutcomeKnownSql,
} from '@ai-agents-observability/db';
import {
  ERROR_RATE_CRITICAL,
  ERROR_RATE_MIN_CALLS,
  ERROR_RATE_WARN,
  ERROR_RATE_WINDOW_DAYS,
} from '@ai-agents-observability/schemas';

/**
 * `outcomes(key, known_calls, failed_calls)`: how many tool calls ended in a known
 * way, and how many of those failed, for org-visible users. A null `key` gives one row.
 *
 * `sessions.tool_error_count / tool_call_count` cannot give this: neither counter
 * says whether the agent reports outcomes at all, so an agent that never does reads
 * as a perfect 0% error rate. Completed rows are enough here (no need for
 * `toolCallsSql`), because a call with only a `PreToolUse` has no known outcome.
 */
export function toolOutcomesCte(key: 'agent_type' | 'user_id' | null, since: Date): Prisma.Sql {
  return Prisma.sql`outcomes AS (
      SELECT ${Prisma.raw(key ? `e.${key}` : `'org'::text`)} AS key,
             COUNT(*) FILTER (WHERE ${toolOutcomeKnownSql('e')}) AS known_calls,
             COUNT(*) FILTER (WHERE ${toolFailedSql('e')})       AS failed_calls
      FROM interactive_events e
      JOIN users eu ON eu.id = e.user_id AND eu.deactivated_at IS NULL
      LEFT JOIN visibility_policies evp ON evp.user_id = eu.id
      WHERE e.ts >= ${since}
        AND e.event_type = 'PostToolUse'
        AND e.tool_name IS NOT NULL
        AND COALESCE(evp.share_metadata_with_org, true) = true
      GROUP BY 1
    )`;
}

export type HighErrorRate = {
  /** Calls whose outcome the agent reported. */
  calls: number;
  errorRate: number;
  errors: number;
  severity: 'critical' | 'warn';
};

/**
 * Whether the org's tool error rate is high now. The alert engine and the org dashboard
 * both call this.
 */
export async function getHighErrorRate(
  db: { $queryRaw: PrismaClient['$queryRaw'] },
  now = new Date(),
): Promise<HighErrorRate | null> {
  const since = new Date(now.getTime() - ERROR_RATE_WINDOW_DAYS * 86_400_000);
  const rows = await db.$queryRaw<{ failed_calls: bigint; known_calls: bigint }[]>(Prisma.sql`
    WITH ${toolOutcomesCte(null, since)}
    SELECT known_calls, failed_calls FROM outcomes
  `);
  const calls = Number(rows[0]?.known_calls ?? 0);
  const errors = Number(rows[0]?.failed_calls ?? 0);
  if (calls < ERROR_RATE_MIN_CALLS || errors / calls <= ERROR_RATE_WARN) {
    return null;
  }
  const errorRate = errors / calls;
  return {
    calls,
    errorRate,
    errors,
    severity: errorRate > ERROR_RATE_CRITICAL ? 'critical' : 'warn',
  };
}
