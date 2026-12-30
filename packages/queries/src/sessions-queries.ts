import {
  type $Enums,
  Prisma,
  skillInvocationsSql,
  toolCallsSql,
  toolFailedSql,
  toolOutcomeKnownSql,
} from '@ai-agents-observability/db';
import { FRICTION_BAND_HIGH, FRICTION_BAND_LOW } from '@ai-agents-observability/schemas';
import { getAllRunsPrisma, getPrisma } from './db';

export type ModelBreakdownRow = {
  // Number of LLM-bearing events recorded for this model — not logical turns.
  calls: number;
  inputTokens: bigint;
  model: string;
  outputTokens: bigint;
};

const VALID_STATUSES = new Set<string>([
  'ACTIVE',
  'COMPLETED',
  'CRASHED',
  'TIMED_OUT',
  'ABANDONED',
]);

const MAX_PAGE = 10_000;

export type FrictionBand = 'low' | 'medium' | 'high';

// Maps a friction band to a frictionScore range predicate. Bands per P7-003:
// Low < FRICTION_BAND_LOW, Medium ..HIGH, High above. Range comparisons on a
// nullable column never match NULL, so insufficient-data sessions are excluded
// from every band.
export function frictionBandWhere(band: FrictionBand): Prisma.FloatNullableFilter {
  if (band === 'low') {
    return { lt: FRICTION_BAND_LOW };
  }
  if (band === 'high') {
    return { gt: FRICTION_BAND_HIGH };
  }
  return { gte: FRICTION_BAND_LOW, lte: FRICTION_BAND_HIGH };
}

export type SessionRow = {
  /** AgentType enum value ('CLAUDE_CODE', …) — label it with `agentDisplayName`. */
  agentType: string;
  costUsd: number;
  durationSeconds: number | null;
  endedAt: Date | null;
  eventCount: number;
  frictionScore: number | null;
  jiraKey: string | null;
  repoName: string | null;
  sessionId: string;
  shapeLabel: string | null;
  startedAt: Date;
  status: string;
};

export type SessionDetail = {
  /** AgentType enum value ('CLAUDE_CODE', …) — label it with `agentDisplayName`. */
  agentType: string;
  agentVersion: string | null;
  branch: string | null;
  claudeCodeVersion: string | null;
  clearCount: number;
  commitSha: string | null;
  compactionCount: number;
  costUsd: number;
  durationSeconds: number | null;
  endedAt: Date | null;
  endReason: string | null;
  frictionScore: number | null;
  isResume: boolean;
  jiraKey: string | null;
  repoId: string | null;
  inputTokens: bigint;
  interruptCount: number;
  notificationCount: number;
  os: string | null;
  outputTokens: bigint;
  permissionDenyCount: number;
  permissionPromptCount: number;
  prReviewDecision: string | null;
  primaryModel: string | null;
  repoName: string | null;
  resumedFromSessionId: string | null;
  sessionId: string;
  shapeLabel: string | null;
  startedAt: Date;
  status: string;
  toolCallCount: number;
  toolErrorCount: number;
  transcriptS3Key: string | null;
  userMessageCount: number;
};

export const SESSIONS_PAGE_SIZE = 50;

export type SessionFilters = {
  agentTypes?: string[];
  dateFrom?: Date;
  dateTo?: Date;
  frictionBand?: FrictionBand;
  mode?: string;
  repo?: string;
  shapeLabels?: string[];
  status?: string;
};

/** `owner/name`, as `listDistinctRepos` offers it, is one repo; anything else is a search. */
function repoWhere(repo: string): Prisma.RepoWhereInput {
  const [owner, name, ...rest] = repo.split('/');
  if (owner && name && rest.length === 0) {
    return {
      githubName: { equals: name, mode: 'insensitive' },
      githubOwner: { equals: owner, mode: 'insensitive' },
    };
  }
  return {
    OR: [
      { githubName: { contains: repo, mode: 'insensitive' } },
      { githubOwner: { contains: repo, mode: 'insensitive' } },
    ],
  };
}

function ownSessionsWhere(userId: string, opts: SessionFilters): Prisma.SessionWhereInput {
  const validatedStatus =
    opts.status && VALID_STATUSES.has(opts.status)
      ? (opts.status as $Enums.SessionStatus)
      : undefined;

  return {
    // The session LIST is a human surface — "sessions I had" — so it excludes CI
    // and eval runs, matching every aggregate on the same page. The per-session
    // drill-downs below deliberately do NOT filter (see their exempt markers):
    // once you are looking at one session by id, the page must show that
    // session's own data rather than render empty tabs.
    runKind: 'INTERACTIVE',
    userId,
    ...(validatedStatus ? { status: validatedStatus } : {}),
    ...(opts.dateFrom || opts.dateTo
      ? {
          startedAt: {
            ...(opts.dateFrom ? { gte: opts.dateFrom } : {}),
            ...(opts.dateTo ? { lte: opts.dateTo } : {}),
          },
        }
      : {}),
    ...(opts.repo
      ? {
          repo: repoWhere(opts.repo),
        }
      : {}),
    ...(opts.shapeLabels?.length ? { shapeLabel: { in: opts.shapeLabels } } : {}),
    ...(opts.agentTypes?.length
      ? { agentType: { in: opts.agentTypes as $Enums.AgentType[] } }
      : {}),
    ...(opts.frictionBand ? { frictionScore: frictionBandWhere(opts.frictionBand) } : {}),
    ...(opts.mode ? { mode: opts.mode } : {}),
  };
}

export async function listSessions(
  userId: string,
  opts: SessionFilters & { page: number },
): Promise<{ sessions: SessionRow[]; total: number }> {
  const prisma = getPrisma();

  const safePage = Math.min(Math.max(1, opts.page), MAX_PAGE);
  const where = ownSessionsWhere(userId, opts);

  const [total, rows] = await Promise.all([
    prisma.session.count({ where }),
    prisma.session.findMany({
      include: {
        repo: { select: { githubName: true, githubOwner: true } },
      },
      // The id breaks ties: sessions sharing a started_at (an import, the seed) otherwise
      // repeat or go missing across page boundaries.
      orderBy: [{ startedAt: 'desc' }, { sessionId: 'desc' }],
      skip: (safePage - 1) * SESSIONS_PAGE_SIZE,
      take: SESSIONS_PAGE_SIZE,
      where,
    }),
  ]);

  return { sessions: rows.map(toSessionRow), total };
}

const EXPORT_BATCH_SIZE = 1000;

/** Every session `listSessions` would page through, newest first, in batches read by cursor. */
export async function* iterateSessions(
  userId: string,
  opts: SessionFilters,
): AsyncGenerator<SessionRow[]> {
  const prisma = getPrisma();
  const where = ownSessionsWhere(userId, opts);
  let after: string | undefined;
  while (true) {
    const rows: SessionWithRepo[] = await prisma.session.findMany({
      include: {
        repo: { select: { githubName: true, githubOwner: true } },
      },
      orderBy: [{ startedAt: 'desc' }, { sessionId: 'desc' }],
      take: EXPORT_BATCH_SIZE,
      where,
      ...(after ? { cursor: { sessionId: after }, skip: 1 } : {}),
    });
    if (rows.length > 0) {
      yield rows.map(toSessionRow);
    }
    if (rows.length < EXPORT_BATCH_SIZE) {
      return;
    }
    after = rows.at(-1)?.sessionId;
  }
}

export function toSessionRow(s: SessionWithRepo): SessionRow {
  return {
    agentType: s.agentType,
    costUsd: Number(s.totalCostUsd),
    durationSeconds: s.endedAt
      ? Math.round((s.endedAt.getTime() - s.startedAt.getTime()) / 1000)
      : null,
    endedAt: s.endedAt,
    eventCount: s.toolCallCount + s.userMessageCount,
    frictionScore: s.frictionScore,
    jiraKey: s.jiraKey,
    repoName: s.repo ? `${s.repo.githubOwner}/${s.repo.githubName}` : null,
    sessionId: s.sessionId,
    shapeLabel: s.shapeLabel,
    startedAt: s.startedAt,
    status: s.status,
  };
}

/**
 * One session's detail row, by id, for its owner.
 *
 * run-kind-exempt: a session detail page is scoped to a single session the caller
 * already owns and named by id — it is not a population, so there is no population
 * to skew. A CI or eval session is kept out of `listSessions` above, but if you
 * hold its link it opens and shows its own numbers.
 */
export async function getSession(userId: string, sessionId: string): Promise<SessionDetail | null> {
  // The exemption has to be asked for: `findFirst` on the guarded client has
  // `run_kind = 'INTERACTIVE'` injected, which made a CI or eval session's own page a 404
  // for its owner while the search and facets that link to it listed it.
  const prisma = getAllRunsPrisma('one session, named by id, read by its owner');

  const s = await prisma.session.findFirst({
    include: {
      repo: { select: { githubName: true, githubOwner: true } },
    },
    where: { sessionId, userId },
  });

  return s ? toSessionDetail(s) : null;
}

/**
 * Detail rows for several sessions in ONE query, owner-scoped: an id that is not the caller's
 * is simply absent from the result. The batch form of `getSession`, for list surfaces.
 *
 * run-kind-exempt: rows named by id, for their owner. Not a population, so there is nothing
 * to skew (the same reasoning as `getSession`).
 */
export async function getSessionDetailsByIds(
  userId: string,
  sessionIds: readonly string[],
): Promise<Map<string, SessionDetail>> {
  if (sessionIds.length === 0) {
    return new Map();
  }
  const prisma = getAllRunsPrisma('sessions named by id, read by their owner');
  const rows = await prisma.session.findMany({
    include: {
      repo: { select: { githubName: true, githubOwner: true } },
    },
    where: { sessionId: { in: [...new Set(sessionIds)] }, userId },
  });
  return new Map(rows.map((s) => [s.sessionId, toSessionDetail(s)]));
}

function toSessionDetail(s: SessionWithRepo): SessionDetail {
  return {
    agentType: s.agentType,
    agentVersion: s.agentVersion,
    branch: s.gitBranch,
    claudeCodeVersion: s.claudeCodeVersion,
    clearCount: s.clearCount,
    commitSha: s.gitCommit,
    compactionCount: s.compactionCount,
    costUsd: Number(s.totalCostUsd),
    durationSeconds: s.endedAt
      ? Math.round((s.endedAt.getTime() - s.startedAt.getTime()) / 1000)
      : null,
    endedAt: s.endedAt,
    endReason: s.endReason,
    frictionScore: s.frictionScore,
    inputTokens: s.totalInputTokens,
    interruptCount: s.interruptCount,
    isResume: s.isResume,
    jiraKey: s.jiraKey,
    notificationCount: s.notificationCount,
    os: s.os,
    outputTokens: s.totalOutputTokens,
    permissionDenyCount: s.permissionDenyCount,
    permissionPromptCount: s.permissionPromptCount,
    primaryModel: s.primaryModel,
    prReviewDecision: s.prReviewDecision,
    repoId: s.repoId,
    repoName: s.repo ? `${s.repo.githubOwner}/${s.repo.githubName}` : null,
    resumedFromSessionId: s.resumedFromSessionId,
    sessionId: s.sessionId,
    shapeLabel: s.shapeLabel,
    startedAt: s.startedAt,
    status: s.status,
    toolCallCount: s.toolCallCount,
    toolErrorCount: s.toolErrorCount,
    transcriptS3Key: s.transcriptS3Key,
    userMessageCount: s.userMessageCount,
  };
}

type SessionWithRepo = Prisma.SessionGetPayload<{
  include: { repo: { select: { githubName: true; githubOwner: true } } };
}>;

/**
 * Real per-model token/turn breakdown for a session, from the events firehose.
 * The sessions row only has per-model TURN counts and session-total tokens — not
 * per-model token splits — so a truthful model table must aggregate events by
 * `model`. Scoped by userId as defense-in-depth (callers already own-check).
 */
export async function getSessionModelBreakdown(
  userId: string,
  sessionId: string,
): Promise<ModelBreakdownRow[]> {
  const prisma = getPrisma();
  const rows = await prisma.$queryRaw<
    { calls: bigint; input_tokens: bigint | null; model: string; output_tokens: bigint | null }[]
  >(Prisma.sql`
    SELECT model,
           COUNT(*) AS calls,
           COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
           COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens
    -- run-kind-exempt: scoped to one session by id, for its owner. A session
    -- detail page must show that session's own events whatever its run_kind —
    -- filtering here rendered the model tab of a CI session empty with no
    -- explanation, while the session itself stayed openable.
    FROM events
    WHERE session_id = ${sessionId}::uuid
      AND user_id = ${userId}::uuid
      AND model IS NOT NULL
    GROUP BY model
    ORDER BY calls DESC
  `);

  return rows.map((r) => ({
    calls: Number(r.calls),
    inputTokens: r.input_tokens ?? 0n,
    model: r.model,
    outputTokens: r.output_tokens ?? 0n,
  }));
}

export type SessionEvent = {
  eventType: string;
  mcpServer: string | null;
  mcpTool: string | null;
  model: string | null;
  slashCommand: string | null;
  subagentType: string | null;
  toolName: string | null;
  /** The call ran and the agent reported a non-zero status. */
  toolFailed: boolean;
  toolWasDenied: boolean | null;
  ts: Date;
};

/**
 * Row cap for the per-session Timeline. The page compares against it to say the
 * list was cut short instead of ending silently at the 500th event.
 */
export const SESSION_EVENTS_LIMIT = 500;

export async function getSessionEvents(userId: string, sessionId: string): Promise<SessionEvent[]> {
  const prisma = getPrisma();
  const rows = await prisma.$queryRaw<
    {
      event_type: string;
      mcp_server: string | null;
      mcp_tool: string | null;
      model: string | null;
      slash_command: string | null;
      subagent_type: string | null;
      tool_failed: boolean;
      tool_name: string | null;
      tool_was_denied: boolean | null;
      ts: Date;
    }[]
  >(Prisma.sql`
    SELECT ts,
           event_type,
           tool_name,
           tool_was_denied,
           ${toolFailedSql('events')} AS tool_failed,
           mcp_server,
           mcp_tool,
           slash_command,
           subagent_type,
           model
    -- run-kind-exempt: scoped to one session by id, for its owner (see
    -- getSessionModelBreakdown). Per-session drill-downs are not a population.
    FROM events
    WHERE session_id = ${sessionId}::uuid
      AND user_id = ${userId}::uuid
    ORDER BY ts ASC
    LIMIT ${SESSION_EVENTS_LIMIT}
  `);

  return rows.map((r) => ({
    eventType: r.event_type,
    mcpServer: r.mcp_server,
    mcpTool: r.mcp_tool,
    model: r.model,
    slashCommand: r.slash_command,
    subagentType: r.subagent_type,
    toolFailed: r.tool_failed,
    toolName: r.tool_name,
    toolWasDenied: r.tool_was_denied,
    ts: r.ts,
  }));
}

export type SessionToolRow = {
  avgDurationMs: number | null;
  callCount: number;
  deniedCount: number;
  errorCount: number;
  /** Calls whose outcome the agent reported: the denominator of an error rate. */
  knownCount: number;
  toolCategory: string | null;
  toolName: string;
};

export type SessionSubagentRow = {
  subagentType: string;
  useCount: number;
};

/**
 * One privacy-safe, per-turn aggregate used by the session visual surface. Usage without a
 * turn number has one row per model, on turn 0.
 */
export type SessionVisualPoint = {
  cacheCreationTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  inputTokens: number;
  model: string | null;
  outputTokens: number;
  /** Usage of the session's subagents, whose turns have no number in the session. */
  subagent: boolean;
  subagentCalls: number;
  toolCalls: number;
  /** Refused by the developer or a permission rule. */
  toolDenies: number;
  toolErrors: number;
  /** Calls whose end was never reported: not a success. */
  toolUnknown: number;
  turn: number;
};

/**
 * Aggregates the event firehose to one row per turn. The detail page never
 * exposes event content, hashes, or owner-only scoring data; these are the
 * same numeric dimensions already present in the session tabs.
 */
export async function getSessionVisuals(
  userId: string,
  sessionId: string,
): Promise<SessionVisualPoint[]> {
  const rows = await getPrisma().$queryRaw<
    {
      cache_creation_tokens: bigint;
      cache_read_tokens: bigint;
      cost_usd: string | null;
      input_tokens: bigint;
      model: string | null;
      output_tokens: bigint;
      subagent: boolean;
      subagent_calls: bigint;
      tool_calls: bigint;
      tool_denies: bigint;
      tool_errors: bigint;
      tool_unknown: bigint;
      turn: number;
    }[]
  >(Prisma.sql`
    -- allRuns: one session by id, for its owner, like the events scan below.
    WITH calls AS (
      SELECT COALESCE(c.turn_number, 0) AS turn,
             COUNT(*) AS tool_calls,
             COUNT(*) FILTER (WHERE ${toolFailedSql('c')}) AS tool_errors,
             COUNT(*) FILTER (WHERE c.tool_was_denied IS TRUE) AS tool_denies,
             COUNT(*) FILTER (
               WHERE c.tool_was_denied IS NOT TRUE AND NOT ${toolOutcomeKnownSql('c')}
             ) AS tool_unknown,
             COUNT(*) FILTER (WHERE c.subagent_type IS NOT NULL) AS subagent_calls
      FROM ${toolCallsSql(
        Prisma.sql`session_id = ${sessionId}::uuid AND user_id = ${userId}::uuid`,
        { allRuns: true },
      )} c
      GROUP BY 1
    ),
    usage AS (
    SELECT COALESCE(turn_number, 0) AS turn,
           (turn_number IS NULL AND model IS NOT NULL
            AND metadata->>'agent_id' IS NOT NULL) AS subagent,
           MIN(model) FILTER (WHERE model IS NOT NULL) AS model,
           COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
           COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
           COALESCE(SUM(cache_read_tokens), 0)::bigint AS cache_read_tokens,
           COALESCE(SUM(cache_creation_tokens), 0)::bigint AS cache_creation_tokens,
           COALESCE(SUM(cost_usd), 0) AS cost_usd
    -- run-kind-exempt: scoped to one session by id, for its owner. This is a
    -- detail visualization, not a population aggregate.
    FROM events
    WHERE session_id = ${sessionId}::uuid
      AND user_id = ${userId}::uuid
    GROUP BY 1, 2, CASE WHEN turn_number IS NULL THEN model END
    ),
    turns AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY turn ORDER BY subagent, model NULLS FIRST) AS n
      FROM usage
    )
    SELECT t.*,
           COALESCE(calls.tool_calls, 0)     AS tool_calls,
           COALESCE(calls.tool_errors, 0)    AS tool_errors,
           COALESCE(calls.tool_denies, 0)    AS tool_denies,
           COALESCE(calls.tool_unknown, 0)   AS tool_unknown,
           COALESCE(calls.subagent_calls, 0) AS subagent_calls
    FROM turns t
    -- Turn 0 can have several rows; its calls go on the first.
    LEFT JOIN calls ON calls.turn = t.turn AND t.n = 1
    ORDER BY t.subagent, t.turn, t.n
  `);

  return rows.map((r) => ({
    cacheCreationTokens: Number(r.cache_creation_tokens),
    cacheReadTokens: Number(r.cache_read_tokens),
    costUsd: Number(r.cost_usd ?? 0),
    inputTokens: Number(r.input_tokens),
    model: r.model,
    outputTokens: Number(r.output_tokens),
    subagent: r.subagent,
    subagentCalls: Number(r.subagent_calls),
    toolCalls: Number(r.tool_calls),
    toolDenies: Number(r.tool_denies),
    toolErrors: Number(r.tool_errors),
    toolUnknown: Number(r.tool_unknown),
    turn: r.turn,
  }));
}

export async function getSessionToolBreakdown(
  userId: string,
  sessionId: string,
): Promise<{ subagents: SessionSubagentRow[]; tools: SessionToolRow[] }> {
  const prisma = getPrisma();
  // allRuns below: one session by id, for its owner (see getSessionModelBreakdown).
  // Per-session drill-downs are not a population.
  const own = Prisma.sql`session_id = ${sessionId}::uuid AND user_id = ${userId}::uuid`;
  const [toolRows, subagentRows] = await Promise.all([
    prisma.$queryRaw<
      {
        avg_duration_ms: string | null;
        call_count: bigint;
        denied_count: bigint;
        error_count: bigint;
        known_count: bigint;
        tool_category: string | null;
        tool_name: string;
      }[]
    >(Prisma.sql`
      SELECT
        tool_name,
        tool_category,
        COUNT(*)                                              AS call_count,
        COUNT(*) FILTER (WHERE ${toolFailedSql('c')})        AS error_count,
        COUNT(*) FILTER (WHERE ${toolOutcomeKnownSql('c')})  AS known_count,
        COUNT(*) FILTER (WHERE tool_was_denied = true)       AS denied_count,
        AVG(tool_duration_ms)::text                          AS avg_duration_ms
      FROM ${toolCallsSql(own, { allRuns: true })} c
      GROUP BY tool_name, tool_category
      ORDER BY call_count DESC
    `),
    prisma.$queryRaw<{ subagent_type: string; use_count: bigint }[]>(Prisma.sql`
      SELECT subagent_type, COUNT(*) AS use_count
      FROM ${toolCallsSql(Prisma.sql`${own} AND subagent_type IS NOT NULL`, { allRuns: true })} c
      GROUP BY subagent_type
      ORDER BY use_count DESC
    `),
  ]);

  return {
    subagents: subagentRows.map((r) => ({
      subagentType: r.subagent_type,
      useCount: Number(r.use_count),
    })),
    tools: toolRows.map((r) => ({
      avgDurationMs: r.avg_duration_ms != null ? Math.round(Number(r.avg_duration_ms)) : null,
      callCount: Number(r.call_count),
      deniedCount: Number(r.denied_count),
      errorCount: Number(r.error_count),
      knownCount: Number(r.known_count),
      toolCategory: r.tool_category,
      toolName: r.tool_name,
    })),
  };
}

export type SessionSkillRow = {
  skillName: string;
  skillPath: string | null;
  slashCommand: string | null;
  useCount: number;
};

export async function getSessionSkills(
  userId: string,
  sessionId: string,
): Promise<SessionSkillRow[]> {
  const prisma = getPrisma();
  const rows = await prisma.$queryRaw<
    {
      skill_name: string;
      skill_path: string | null;
      slash_command: string | null;
      use_count: bigint;
    }[]
  >(Prisma.sql`
    SELECT skill_name, skill_path, slash_command, COUNT(*) AS use_count
    -- allRuns: one session by id, for its owner (see getSessionModelBreakdown).
    FROM ${skillInvocationsSql(
      Prisma.sql`
        session_id = ${sessionId}::uuid
        AND user_id = ${userId}::uuid
        AND skill_name IS NOT NULL
      `,
      { allRuns: true },
    )} c
    GROUP BY skill_name, skill_path, slash_command
    ORDER BY use_count DESC
  `);
  return rows.map((r) => ({
    skillName: r.skill_name,
    skillPath: r.skill_path,
    slashCommand: r.slash_command,
    useCount: Number(r.use_count),
  }));
}

export type SessionOrgContext = {
  displayName: string | null;
  email: string | null;
  ownerLogin: string | null;
  ownerUserId: string;
  shareTranscriptsWithOrg: boolean;
  transcriptS3Key: string | null;
};

/**
 * Resolves the owner, org-transcript-sharing policy, and transcript pointer for a
 * session, WITHOUT scoping to the caller. For org-admin drill-in only — callers
 * MUST gate with `requireOrgAdmin()` and write an audit row before using the
 * result. Returns null if the session does not exist.
 *
 * run-kind-exempt: a single session resolved by id — an access-control and
 * pointer lookup, not a metric. Hiding CI sessions here would only turn an
 * audited admin drill-in into a confusing 404.
 */
export async function getSessionOrgContext(sessionId: string): Promise<SessionOrgContext | null> {
  const s = await getPrisma().session.findUnique({
    select: {
      transcriptS3Key: true,
      user: {
        select: {
          displayName: true,
          email: true,
          githubLogin: true,
          visibilityPolicy: { select: { shareTranscriptsWithOrg: true } },
        },
      },
      userId: true,
    },
    where: { sessionId },
  });
  if (!s) {
    return null;
  }
  return {
    displayName: s.user.displayName,
    email: s.user.email,
    ownerLogin: s.user.githubLogin,
    ownerUserId: s.userId,
    // Conservative default: if no policy row exists, transcripts are NOT org-shared.
    shareTranscriptsWithOrg: s.user.visibilityPolicy?.shareTranscriptsWithOrg ?? false,
    transcriptS3Key: s.transcriptS3Key,
  };
}

/**
 * Repo options for the session-list filter. Filtered the same way as
 * `listSessions`, so the dropdown cannot offer a repo that selects nothing.
 */
export async function listDistinctRepos(userId: string): Promise<string[]> {
  const prisma = getPrisma();

  const sessions = await prisma.session.findMany({
    distinct: ['repoId'],
    include: { repo: { select: { githubName: true, githubOwner: true } } },
    where: { repoId: { not: null }, runKind: 'INTERACTIVE', userId },
  });

  return sessions
    .filter((s) => s.repo !== null)
    .map((s) => `${s.repo?.githubOwner}/${s.repo?.githubName}`)
    .sort();
}
