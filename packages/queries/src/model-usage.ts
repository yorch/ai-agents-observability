import { Prisma } from '@ai-agents-observability/db';
import { getPrisma } from './db';

/**
 * What each model cost, per session: the only definition of it.
 *
 * A session can use several models (a subagent on a cheaper one), so grouping by
 * `sessions.primary_model` credits the whole session to one of them, and pages that did
 * disagreed with pages that read events. Every model table and chart uses this.
 *
 * One row per (session, model), for sessions that STARTED in the window. The model comes
 * from the events. What the events do not explain (they were swept, or carry no model)
 * goes to the session's primary model, so the costs add up to the sessions' own total,
 * which is what the headline numbers show.
 *
 * `is_primary` is true on exactly one row per session: count that to count sessions.
 *
 * `sessions` selects from `interactive_sessions s` joined to `users u` and
 * `visibility_policies vp`, so a caller's predicate names those aliases.
 */
export function modelUsageSql(sessionWhere: Prisma.Sql, since: Date): Prisma.Sql {
  return Prisma.sql`(
    WITH picked AS MATERIALIZED (
      SELECT s.session_id, s.user_id, s.started_at, s.agent_type::text AS agent_type,
             COALESCE(s.primary_model, 'unknown') AS primary_model,
             s.total_cost_usd, s.total_input_tokens, s.total_output_tokens,
             s.total_cache_read, s.total_cache_creation
      FROM interactive_sessions s
      JOIN users u ON u.id = s.user_id
      LEFT JOIN visibility_policies vp ON vp.user_id = u.id
      WHERE s.started_at >= ${since} AND (${sessionWhere})
    ),
    by_event AS (
      SELECT e.session_id, COALESCE(e.model, p.primary_model) AS model,
             SUM(COALESCE(e.cost_usd, 0))              AS cost_usd,
             SUM(COALESCE(e.input_tokens, 0))          AS input_tokens,
             SUM(COALESCE(e.output_tokens, 0))         AS output_tokens,
             SUM(COALESCE(e.cache_read_tokens, 0))     AS cache_read,
             SUM(COALESCE(e.cache_creation_tokens, 0)) AS cache_creation,
             COUNT(e.model)                            AS turns
      FROM interactive_events e
      JOIN picked p ON p.session_id = e.session_id
      -- A day of slack: it only lets the scan skip old chunks.
      WHERE e.ts >= ${new Date(since.getTime() - 86_400_000)}
        AND (e.model IS NOT NULL OR e.cost_usd IS NOT NULL)
      GROUP BY 1, 2
    ),
    combined AS (
      SELECT session_id, model, cost_usd, input_tokens, output_tokens, cache_read,
             cache_creation, turns
      FROM by_event
      UNION ALL
      SELECT p.session_id, p.primary_model,
             p.total_cost_usd       - COALESCE(SUM(b.cost_usd), 0),
             p.total_input_tokens   - COALESCE(SUM(b.input_tokens), 0),
             p.total_output_tokens  - COALESCE(SUM(b.output_tokens), 0),
             p.total_cache_read     - COALESCE(SUM(b.cache_read), 0),
             p.total_cache_creation - COALESCE(SUM(b.cache_creation), 0),
             0
      FROM picked p LEFT JOIN by_event b ON b.session_id = p.session_id
      GROUP BY p.session_id, p.primary_model, p.total_cost_usd, p.total_input_tokens,
               p.total_output_tokens, p.total_cache_read, p.total_cache_creation
    )
    SELECT c.session_id, p.user_id, p.started_at, p.agent_type, c.model,
           c.model = p.primary_model     AS is_primary,
           SUM(c.cost_usd)               AS cost_usd,
           SUM(c.input_tokens)::bigint   AS input_tokens,
           SUM(c.output_tokens)::bigint  AS output_tokens,
           SUM(c.cache_read)::bigint     AS cache_read,
           SUM(c.cache_creation)::bigint AS cache_creation,
           SUM(c.turns)::bigint          AS turns
    FROM combined c JOIN picked p ON p.session_id = c.session_id
    GROUP BY c.session_id, p.user_id, p.started_at, p.agent_type, c.model, p.primary_model
  )`;
}

/** Sessions of people who share metadata with the org. */
export const ORG_SESSIONS = Prisma.sql`
  u.deactivated_at IS NULL AND COALESCE(vp.share_metadata_with_org, true) = true`;

export type ModelUsageRow = {
  cacheCreationTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  inputTokens: number;
  model: string;
  outputTokens: number;
  /** Sessions that used this model. One session can count under several models. */
  sessionCount: number;
  turns: number;
  userIds: string[];
};

/** Model totals over a set of sessions, dearest first. */
export async function getModelUsage(
  sessionWhere: Prisma.Sql,
  since: Date,
): Promise<ModelUsageRow[]> {
  const rows = await getPrisma().$queryRaw<
    {
      cache_creation: bigint;
      cache_read: bigint;
      cost_usd: string;
      input_tokens: bigint;
      model: string;
      output_tokens: bigint;
      session_count: bigint;
      turns: bigint;
      user_ids: string[];
    }[]
  >(Prisma.sql`
    SELECT model,
           SUM(cost_usd)::text            AS cost_usd,
           SUM(input_tokens)::bigint      AS input_tokens,
           SUM(output_tokens)::bigint     AS output_tokens,
           SUM(cache_read)::bigint        AS cache_read,
           SUM(cache_creation)::bigint    AS cache_creation,
           SUM(turns)::bigint             AS turns,
           COUNT(*)::bigint               AS session_count,
           ARRAY_AGG(DISTINCT user_id::text) AS user_ids
    FROM ${modelUsageSql(sessionWhere, since)} m
    GROUP BY model
    ORDER BY SUM(cost_usd) DESC, model
  `);
  return rows.map((r) => ({
    cacheCreationTokens: Number(r.cache_creation),
    cacheReadTokens: Number(r.cache_read),
    costUsd: Number(r.cost_usd),
    inputTokens: Number(r.input_tokens),
    model: r.model,
    outputTokens: Number(r.output_tokens),
    sessionCount: Number(r.session_count),
    turns: Number(r.turns),
    userIds: r.user_ids,
  }));
}
