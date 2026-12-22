import { Prisma } from './generated/client/client';

/**
 * "One tool call" as SQL: the only definition of it (DATA-01, DATA-02, DATA-13).
 *
 * A call normally reaches `events` twice, as a `PreToolUse` and a `PostToolUse`
 * row, and **both carry the full tool block** (`mcp_server`, `skill_name`,
 * `subagent_type`, ...). A query that counts rows therefore counts every call
 * twice. Filtering to `PostToolUse` is not right either: a Claude Code call that
 * failed before failures were captured left only its `PreToolUse` row, so the
 * filter drops exactly the calls an error surface exists to show.
 *
 * So a call is identified by the host agent's own `tool_use_id` within its session,
 * and its best row speaks for it: the `PostToolUse` if there is one, preferring a
 * row that knows its outcome. Agents that send no per-call id cannot be paired, so
 * for them the `PostToolUse` row *is* the call and a lone `PreToolUse` is ignored:
 * counting it would double every one of their completed calls.
 *
 * It lives in this package because `packages/queries` and an ingest job both need
 * it and neither may depend on the other.
 */

/** Everything a tool aggregate reads. Narrow on purpose: these rows are sorted. */
const CALL_COLUMNS = Prisma.raw(`
  event_id, session_id, user_id, ts, agent_type, event_type, turn_number,
  tool_name, tool_category, tool_input_bytes, tool_output_bytes, tool_duration_ms,
  tool_exit_status, tool_was_denied, mcp_server, mcp_tool, subagent_type,
  skill_name, skill_path, slash_command, attributed_cost_usd, downstream_cost_usd`);

type CallOptions = {
  /**
   * Include CI and eval runs. Only for a drill-down into one session by id, which
   * must show that session's own data whatever produced it.
   */
  allRuns?: boolean;
};

/**
 * One `DISTINCT ON` over the matching rows. Two things keep it about twice as fast as
 * the plain form (300k calls, 30 days: ~1.5 s to ~0.75 s):
 *
 * - It sorts on a 64-bit hash of the call id, not on the id. Integers sort much faster
 *   than 30-character text. The key is still (session, hash), so two calls merge only
 *   if they collide on 64 bits within one session.
 * - `OFFSET 0` stops the planner from sorting each chunk and merging 30 sorted streams.
 *
 * An anti-join of the `PreToolUse` rows against the `PostToolUse` ones looks cheaper and
 * was not: it reads the window two or three times, the planner misjudges the join, and its
 * parallel hash needs more shared memory than a container has by default.
 */
function distinctCalls(rows: Prisma.Sql, where: Prisma.Sql, opts: CallOptions): Prisma.Sql {
  const source = Prisma.raw(opts.allRuns ? 'events' : 'interactive_events');
  return Prisma.sql`(
    SELECT DISTINCT ON (call_hash, session_id) ${CALL_COLUMNS}
    FROM (
      SELECT ${CALL_COLUMNS},
             hashtextextended(COALESCE(tool_use_id, event_id::text), 0) AS call_hash,
             (event_type = 'PostToolUse')::int * 4
               + (tool_exit_status IS NOT NULL)::int * 2
               + (attributed_cost_usd IS NOT NULL)::int AS preference
      FROM ${source}
      WHERE ${rows}
        AND (event_type <> 'PreToolUse' OR tool_use_id IS NOT NULL)
        AND (${where})
      OFFSET 0
    ) matching
    ORDER BY call_hash, session_id, preference DESC, ts, event_id
  )`;
}

/**
 * A derived table with one row per tool call: `FROM ${toolCallsSql(where)} c`.
 *
 * `where` filters the underlying event rows, so it names bare columns. Put every
 * predicate on the event there rather than outside: it is what lets the partial
 * indexes on `mcp_server` / `skill_name` serve the scan.
 */
export function toolCallsSql(where: Prisma.Sql, opts: CallOptions = {}): Prisma.Sql {
  return distinctCalls(
    Prisma.sql`event_type IN ('PreToolUse', 'PostToolUse') AND tool_name IS NOT NULL`,
    where,
    opts,
  );
}

/**
 * One row per skill or slash-command invocation. The same rule as `toolCallsSql`
 * over a wider set of rows: a `/command` the developer typed arrives on a
 * `UserPromptSubmit`, which is not a tool call but is an invocation.
 */
export function skillInvocationsSql(where: Prisma.Sql, opts: CallOptions = {}): Prisma.Sql {
  return distinctCalls(
    Prisma.sql`(skill_name IS NOT NULL OR slash_command IS NOT NULL)`,
    where,
    opts,
  );
}

/**
 * Agents whose adapter marks a failed call and says nothing about a successful one.
 * For them a `PostToolUse` with no exit status is a success, not an unknown.
 * (apps/hook/src/adapters/{copilot,gemini-cli}.ts)
 */
const FAILURE_ONLY_AGENTS = ['COPILOT', 'GEMINI_CLI'] as const;

/**
 * Did this call fail? A denied call did not: the developer refused it, it is counted
 * as a denial, and some agents report it with a non-zero status as well.
 *
 * `alias` is the row's table alias.
 */
export function toolFailedSql(alias: string): Prisma.Sql {
  const c = Prisma.raw(alias);
  return Prisma.sql`(${c}.tool_exit_status IS NOT NULL AND ${c}.tool_exit_status <> 0
    AND ${c}.tool_was_denied IS DISTINCT FROM true)`;
}

/**
 * Do we know how this call ended? This is the denominator of an error rate. Dividing
 * by every call instead reports a confident 0% for an agent that never says.
 */
export function toolOutcomeKnownSql(alias: string): Prisma.Sql {
  const c = Prisma.raw(alias);
  return Prisma.sql`(${c}.tool_was_denied IS DISTINCT FROM true
    AND (${c}.tool_exit_status IS NOT NULL
         OR (${c}.event_type = 'PostToolUse'
             AND ${c}.agent_type IN (${Prisma.join([...FAILURE_ONLY_AGENTS])}))))`;
}
