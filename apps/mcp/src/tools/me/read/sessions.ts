import { listOwnSessionScores } from '@ai-agents-observability/queries/me-read-queries';
import {
  getOwnSessionFeedbackDetail,
  listActiveSessionShares,
  listSessionPRLinks,
} from '@ai-agents-observability/queries/page-queries/me';
import {
  getSession,
  getSessionDetailsByIds,
  getSessionEvents,
  getSessionModelBreakdown,
  getSessionSkills,
  getSessionToolBreakdown,
  getSessionVisuals,
  listDistinctRepos,
  listSessions,
  SESSIONS_PAGE_SIZE,
  type SessionDetail as SessionDetailRow,
} from '@ai-agents-observability/queries/sessions-queries';
import {
  meGetSession,
  meListSessions,
  parseDayBound,
  SESSION_SHAPES,
  type SessionSummary as SessionSummarySchema,
} from '@ai-agents-observability/schemas';
import type { z } from 'zod';

import { defineTool, McpToolError, type ToolCtx } from '../../registry';
import {
  bigString,
  finiteOrNull,
  iso,
  nextCursor,
  offsetOf,
  pageThrough,
  panel,
  text,
  textOrNull,
  usd,
} from './shared';

type SessionSummary = z.infer<typeof SessionSummarySchema>;
type SessionDetailOut = z.infer<typeof meGetSession.output>;

/** Events returned per call (design 4.2: `events <=200`). */
const EVENTS_CAP = 200;

/**
 * One session's summary from its detail row.
 *
 * `title` is always null: no `sessions` column holds a title, so no query can supply one.
 * `turns` is the user-message count, the closest stored measure of a turn.
 */
export function summaryOf(d: SessionDetailRow): SessionSummary {
  const shape = (SESSION_SHAPES as readonly string[]).includes(d.shapeLabel ?? '')
    ? (d.shapeLabel as SessionSummary['shape'])
    : null;
  return {
    agent_type: d.agentType as SessionSummary['agent_type'],
    branch: textOrNull(d.branch),
    cost_usd: usd(d.costUsd),
    ended_at: iso(d.endedAt),
    friction_score: finiteOrNull(d.frictionScore),
    input_tokens: bigString(d.inputTokens),
    output_tokens: bigString(d.outputTokens),
    repo: textOrNull(d.repoName),
    session_id: d.sessionId,
    shape,
    started_at: d.startedAt.toISOString(),
    status: d.status as SessionSummary['status'],
    title: null,
    tool_calls: d.toolCallCount,
    turns: d.userMessageCount,
  };
}

/** Summaries for a list of ids, owner-scoped: an id that is not the caller's is skipped. */
export async function summariesFor(
  ctx: ToolCtx,
  sessionIds: readonly string[],
): Promise<SessionSummary[]> {
  const details = await getSessionDetailsByIds(ctx.principal.userId, sessionIds);
  return sessionIds.flatMap((id) => {
    const d = details.get(id);
    return d ? [summaryOf(d)] : [];
  });
}

/** A `from`/`to` filter date. An unparseable value is the caller's error, not a database one. */
function parseDay(value: string, field: 'from' | 'to'): Date {
  const parsed = parseDayBound(value, field === 'to' ? 'end' : 'start');
  if (!parsed) {
    throw new McpToolError(
      'invalid_input',
      `${field} must be an ISO date, such as 2026-01-31 or 2026-01-31T09:00:00Z.`,
    );
  }
  return parsed;
}

export const meListSessionsTool = defineTool(meListSessions, async (ctx, input) => {
  const userId = ctx.principal.userId;
  const offset = await offsetOf(ctx, input.cursor);
  const filters = {
    ...(input.agent_type ? { agentTypes: [input.agent_type] } : {}),
    ...(input.from ? { dateFrom: parseDay(input.from, 'from') } : {}),
    ...(input.to ? { dateTo: parseDay(input.to, 'to') } : {}),
    ...(input.band ? { frictionBand: input.band } : {}),
    ...(input.mode ? { mode: input.mode } : {}),
    ...(input.repo ? { repo: input.repo } : {}),
    ...(input.shape ? { shapeLabels: [input.shape] } : {}),
    ...(input.status ? { status: input.status } : {}),
  };
  const { items, total } = await pageThrough(
    async (page) => {
      const res = await listSessions(userId, { ...filters, page });
      return { items: res.sessions, total: res.total };
    },
    SESSIONS_PAGE_SIZE,
    offset,
    input.limit,
  );
  // `listSessions` rows lack agent type, tokens, tool and turn counts: one batched, owner-scoped
  // read fills them in for the whole page.
  const summaries = await summariesFor(
    ctx,
    items.map((s) => s.sessionId),
  );
  const repoFacets = await listDistinctRepos(userId);
  return {
    items: summaries,
    next_cursor: await nextCursor(ctx, offset + items.length, total),
    repo_facets: repoFacets.map((r) => text(r)),
    truncated: false,
  };
});

export const meGetSessionTool = defineTool(meGetSession, async (ctx, input) => {
  const userId = ctx.principal.userId;
  const detail = await getSession(userId, input.session_id);
  if (!detail) {
    // Not the caller's session, or no such session: the same answer for both.
    throw new McpToolError(
      'not_found',
      'Session not found. Use a session_id from me_list_sessions.',
    );
  }
  const want = new Set(input.include ?? []);
  const out: SessionDetailOut = { session: summaryOf(detail) };

  if (want.has('events')) {
    const events = await getSessionEvents(userId, input.session_id);
    out.events = {
      items: events.slice(0, EVENTS_CAP).map((e, i) => ({
        // The query returns no event id; the ordinal in the session timeline stands in.
        cost_usd: null,
        duration_ms: null,
        event_id: `event-${i + 1}`,
        event_type: e.eventType,
        occurred_at: e.ts.toISOString(),
        success: null,
        tool_name: textOrNull(e.toolName),
      })),
      truncated: events.length > EVENTS_CAP,
    };
  }
  if (want.has('models')) {
    const rows = await getSessionModelBreakdown(userId, input.session_id);
    out.models = rows.map((r) => ({
      calls: r.calls,
      input_tokens: bigString(r.inputTokens),
      model: text(r.model),
      output_tokens: bigString(r.outputTokens),
    }));
  }
  if (want.has('tools')) {
    const { tools } = await getSessionToolBreakdown(userId, input.session_id);
    out.tools = tools.map((t) => ({
      calls: t.callCount,
      errors: t.errorCount,
      name: text(t.toolName),
    }));
  }
  if (want.has('skills')) {
    const rows = await getSessionSkills(userId, input.session_id);
    out.skills = rows.map((r) => ({ calls: r.useCount, kind: 'skill', name: text(r.skillName) }));
  }
  if (want.has('visuals')) {
    const points = await getSessionVisuals(userId, input.session_id);
    out.visuals = [
      panel(
        'turns',
        [
          { key: 'turn', label: 'Turn', unit: 'count' },
          { key: 'model', label: 'Model', unit: 'text' },
          { key: 'input_tokens', label: 'Input tokens', unit: 'tokens' },
          { key: 'output_tokens', label: 'Output tokens', unit: 'tokens' },
          { key: 'cache_read_tokens', label: 'Cache read tokens', unit: 'tokens' },
          { key: 'cache_creation_tokens', label: 'Cache creation tokens', unit: 'tokens' },
          { key: 'cost', label: 'Cost', unit: 'usd' },
          { key: 'tool_calls', label: 'Tool calls', unit: 'count' },
          { key: 'tool_errors', label: 'Tool errors', unit: 'count' },
          { key: 'subagent_calls', label: 'Subagent calls', unit: 'count' },
        ],
        points.map((p) => [
          p.turn,
          p.model === null ? null : text(p.model),
          p.inputTokens,
          p.outputTokens,
          p.cacheReadTokens,
          p.cacheCreationTokens,
          finiteOrNull(p.costUsd),
          p.toolCalls,
          p.toolErrors,
          p.subagentCalls,
        ]),
      ),
    ];
  }
  if (want.has('scores')) {
    out.scores = (await listOwnSessionScores(userId, input.session_id)).map((r) => ({
      name: r.name,
      value: finiteOrNull(r.value),
    }));
  }
  if (want.has('feedback')) {
    const f = await getOwnSessionFeedbackDetail(userId, input.session_id);
    out.feedback = f
      ? {
          note: textOrNull(f.note),
          rubric_shape: f.rubricShape as NonNullable<SessionDetailOut['feedback']>['rubric_shape'],
          sentiment: f.sentiment as NonNullable<SessionDetailOut['feedback']>['sentiment'],
          task_outcome: f.taskOutcome as NonNullable<SessionDetailOut['feedback']>['task_outcome'],
        }
      : null;
  }
  if (want.has('prs')) {
    const links = await listSessionPRLinks(input.session_id);
    out.prs = links.map((l) => ({
      link_source: l.linkSource,
      number: l.prNumber,
      repo: text(`${l.pullRequest.repo.githubOwner}/${l.pullRequest.repo.githubName}`),
      state: l.pullRequest.state as 'OPEN' | 'CLOSED' | 'MERGED',
      title: textOrNull(l.pullRequest.title),
    }));
  }
  if (want.has('shares')) {
    const shares = await listActiveSessionShares(input.session_id, ctx.principal.userId);
    out.shares = shares.map((g) => ({
      expires_at: iso(g.expiresAt),
      grant_id: g.id,
      grantee_email: text(g.grantee.email ?? ''),
      grantee_user_id: g.granteeUserId,
    }));
  }
  return out;
});
