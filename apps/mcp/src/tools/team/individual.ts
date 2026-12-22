import {
  type AuditIntent,
  allow,
  type Decision,
  deny,
  type TeamAccess,
} from '@ai-agents-observability/access';
import type { Prisma } from '@ai-agents-observability/db';
import {
  frictionBandWhere,
  getSessionOrgContext,
} from '@ai-agents-observability/queries/sessions-queries';
import {
  getMemberForTeamByUserId,
  getTeamRoster,
  listActiveTeamSessions,
  type MemberProfile,
  resolveTeamVisibility,
} from '@ai-agents-observability/queries/team-queries';
import { daysAgo } from '@ai-agents-observability/queries/time';
import {
  parseDayBound,
  teamGetMember,
  teamGetRoster,
  teamGetSession,
  teamListActiveSessions,
  teamListSessions,
} from '@ai-agents-observability/schemas';
import { loadSessionDetail, type OwnerInfo } from '../org/session-detail';
import {
  hydrateSummaries,
  isUuid,
  personRef,
  SESSION_SUMMARY_INCLUDE,
  type SessionRowForSummary,
  sessionSummaryOf,
  toPanel,
} from '../org/shared';
import { defineTool, invalidCursor, McpToolError, type ToolCtx } from '../registry';
import { findTeamMember, teamAccessFor } from './access';

const lead = teamAccessFor('lead');
const ROSTER_WINDOW_DAYS = 30;
const ACTIVE_POLL_MS = 10_000;

/** The same decision with the audit rows the caller must write before reading. */
function withAudit<T>(d: Decision<T>, intents: readonly AuditIntent[]): Decision<T> {
  return d.ok ? { ...d, audit: [...d.audit, ...intents] } : d;
}

// ── team_get_roster ──────────────────────────────────────────────────────────

type RosterCursor = { skip: number };

/** A member with neither a login nor a name is known to their lead by email. */
async function emailsOfUnnamed(
  ctx: ToolCtx,
  members: readonly { displayName: string | null; githubLogin: string | null; userId: string }[],
): Promise<Map<string, string | null>> {
  const ids = members.filter((m) => !m.githubLogin && !m.displayName).map((m) => m.userId);
  if (ids.length === 0) {
    return new Map();
  }
  const users = await ctx.db.user.findMany({
    select: { email: true, id: true },
    where: { id: { in: ids } },
  });
  return new Map(users.map((u) => [u.id, u.email]));
}

export const teamGetRosterTool = defineTool(
  teamGetRoster,
  async (ctx, input) => {
    const team = ctx.access as TeamAccess;
    const rows = await getTeamRoster(team.teamId, daysAgo(ROSTER_WINDOW_DAYS));
    // Members who keep their metadata from the team are not listed with totals; the
    // schema has no "hidden" shape, so they are omitted rather than shown as zero.
    const visible = rows.filter((r) => r.canViewStats);
    let skip = 0;
    if (input.cursor) {
      try {
        skip = (await ctx.cursor.decode<RosterCursor>(input.cursor)).skip;
      } catch {
        throw invalidCursor();
      }
      if (!Number.isSafeInteger(skip) || skip < 0) {
        throw invalidCursor();
      }
    }
    const page = visible.slice(skip, skip + input.limit);
    const end = skip + page.length;
    const emails = await emailsOfUnnamed(ctx, page);
    return {
      hint: `Totals cover the last ${ROSTER_WINDOW_DAYS} days. Members who do not share metadata with the team are omitted.`,
      items: page.map((m) => ({
        cost_usd: String(m.totalCostUsd ?? 0),
        ...personRef(m.userId, { ...m, email: emails.get(m.userId) ?? null }),
        joined_at: null,
        role: m.role as 'MEMBER' | 'LEAD' | 'MAINTAINER',
        sessions: m.sessionCount ?? 0,
      })),
      next_cursor: end < visible.length ? await ctx.cursor.encode({ skip: end }) : null,
      truncated: false,
    };
  },
  {
    async resolveAccess(ctx, input) {
      const d = await lead(ctx, input);
      return withAudit(
        d,
        d.ok
          ? [
              {
                action: 'EXPORT_TEAM',
                actorUserId: ctx.principal.userId,
                targetTeamId: d.value.teamId,
              },
            ]
          : [],
      );
    },
  },
);

// ── session lists ────────────────────────────────────────────────────────────

type SessionFilters = {
  agent_type?: string | undefined;
  band?: 'low' | 'medium' | 'high' | undefined;
  from?: string | undefined;
  mode?: string | undefined;
  repo?: string | undefined;
  shape?: string | undefined;
  status?: string | undefined;
  to?: string | undefined;
};

type KeysetCursor = { id: string; t: string };

function parseDate(value: string | undefined, bound: 'start' | 'end'): Date | undefined {
  if (value === undefined) {
    return undefined;
  }
  const d = parseDayBound(value, bound);
  if (!d) {
    throw new McpToolError(
      'invalid_input',
      'from and to must be ISO dates, such as 2026-01-31 or 2026-01-31T09:00:00Z.',
    );
  }
  return d;
}

function filterWhere(f: SessionFilters): Prisma.SessionWhereInput {
  const from = parseDate(f.from, 'start');
  const to = parseDate(f.to, 'end');
  const where: Prisma.SessionWhereInput = {};
  if (from || to) {
    where.startedAt = { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) };
  }
  if (f.repo) {
    const slash = f.repo.indexOf('/');
    where.repo =
      slash > 0
        ? { githubName: f.repo.slice(slash + 1), githubOwner: f.repo.slice(0, slash) }
        : { githubName: f.repo };
  }
  if (f.status) {
    where.status = f.status as NonNullable<Prisma.SessionWhereInput['status']>;
  }
  if (f.agent_type) {
    where.agentType = f.agent_type as NonNullable<Prisma.SessionWhereInput['agentType']>;
  }
  if (f.shape) {
    where.shapeLabel = f.shape;
  }
  if (f.mode) {
    where.mode = f.mode;
  }
  if (f.band) {
    where.frictionScore = frictionBandWhere(f.band);
  }
  return where;
}

/**
 * Keyset-paged session summaries for already-authorised owner ids. `userIds` always comes
 * from the privacy resolver (`resolveTeamVisibility`) or a vetted member, never from input.
 */
async function listSessionsFor(
  ctx: ToolCtx,
  userIds: string[],
  filters: SessionFilters,
  cursor: string | undefined,
  limit: number,
) {
  if (userIds.length === 0) {
    return { items: [], next_cursor: null, truncated: false };
  }
  const and: Prisma.SessionWhereInput[] = [filterWhere(filters)];
  if (cursor) {
    let c: KeysetCursor;
    try {
      c = await ctx.cursor.decode<KeysetCursor>(cursor);
    } catch {
      throw invalidCursor();
    }
    const t = new Date(c.t);
    if (Number.isNaN(t.getTime()) || typeof c.id !== 'string') {
      throw invalidCursor();
    }
    and.push({ OR: [{ startedAt: { lt: t } }, { sessionId: { lt: c.id }, startedAt: t }] });
  }
  const rows = (await ctx.db.session.findMany({
    include: SESSION_SUMMARY_INCLUDE,
    orderBy: [{ startedAt: 'desc' }, { sessionId: 'desc' }],
    take: limit + 1,
    where: { AND: and, runKind: 'INTERACTIVE', userId: { in: userIds } },
  })) as unknown as SessionRowForSummary[];
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const more = rows.length > limit && last !== undefined;
  return {
    items: page.map((r) => sessionSummaryOf(r, true)),
    next_cursor:
      more && last
        ? await ctx.cursor.encode({ id: last.sessionId, t: last.startedAt.toISOString() })
        : null,
    truncated: false,
  };
}

export const teamListSessionsTool = defineTool(
  teamListSessions,
  async (ctx, input) => {
    const team = ctx.access as TeamAccess;
    const { visibleIds } = await resolveTeamVisibility(team.teamId);
    const { cursor, limit, team: _team, ...filters } = input;
    return listSessionsFor(ctx, visibleIds, filters, cursor, limit);
  },
  { resolveAccess: lead },
);

// ── team_get_member ──────────────────────────────────────────────────────────

type MemberAccess = TeamAccess & { member: MemberProfile };

export const teamGetMemberTool = defineTool(
  teamGetMember,
  async (ctx, input) => {
    const { member } = ctx.access as MemberAccess;
    const sessions = await listSessionsFor(ctx, [member.userId], {}, input.cursor, input.limit);
    const totals = await ctx.db.session.aggregate({
      _count: { sessionId: true },
      _sum: { toolCallCount: true, totalCostUsd: true },
      where: {
        runKind: 'INTERACTIVE',
        startedAt: { gte: daysAgo(ROSTER_WINDOW_DAYS) },
        userId: member.userId,
      },
    });
    return {
      member: personRef(member.userId, {
        ...member,
        email: (await emailsOfUnnamed(ctx, [member])).get(member.userId) ?? null,
      }),
      sessions,
      totals: toPanel(
        'member_totals',
        {
          sessions: totals._count.sessionId,
          toolCalls: totals._sum.toolCallCount ?? 0,
          totalCostUsd: Number(totals._sum.totalCostUsd ?? 0),
          windowDays: ROSTER_WINDOW_DAYS,
        },
        'Totals cover the last 30 days.',
      ),
    };
  },
  {
    async resolveAccess(ctx, input) {
      const d = await lead(ctx, input);
      if (!d.ok) {
        return d;
      }
      const member = await findTeamMember(d.value.teamId, input.login);
      // `canViewStats` is the member's own `shareMetadataWithTeam`; absent or hidden is 404.
      if (!member?.canViewStats) {
        return deny('not_found');
      }
      return allow({ ...d.value, member }, d.path, [
        ...d.audit,
        {
          action: 'VIEW_SESSION',
          actorUserId: ctx.principal.userId,
          targetTeamId: d.value.teamId,
          targetUserId: member.userId,
        },
      ]);
    },
  },
);

// ── team_get_session ─────────────────────────────────────────────────────────

type SessionAccess = TeamAccess & { owner: OwnerInfo };

export const teamGetSessionTool = defineTool(
  teamGetSession,
  async (ctx, input) => {
    const { owner } = ctx.access as SessionAccess;
    return loadSessionDetail(owner, input.session_id, input.include);
  },
  {
    async resolveAccess(ctx, input) {
      const d = await lead(ctx, input);
      if (!d.ok) {
        return d;
      }
      if (!isUuid(input.session_id)) {
        return deny('not_found');
      }
      const owner = await getSessionOrgContext(input.session_id);
      if (!owner) {
        return deny('not_found');
      }
      // The owner must be an active member of THIS team who shares metadata with it.
      const member = await getMemberForTeamByUserId(d.value.teamId, owner.ownerUserId);
      if (!member?.canViewStats) {
        return deny('not_found');
      }
      return allow({ ...d.value, owner }, d.path, [
        ...d.audit,
        {
          action: 'VIEW_SESSION',
          actorUserId: ctx.principal.userId,
          targetSessionId: input.session_id,
          targetTeamId: d.value.teamId,
          targetUserId: owner.ownerUserId,
        },
      ]);
    },
  },
);

// ── team_list_active_sessions ────────────────────────────────────────────────

const lastPoll = new Map<string, number>();

/** Test seam. */
export function resetActivePollLimits(): void {
  lastPoll.clear();
}

export const teamListActiveSessionsTool = defineTool(
  teamListActiveSessions,
  async (ctx) => {
    const team = ctx.access as TeamAccess;
    const { visibleIds } = await resolveTeamVisibility(team.teamId);
    const active = await listActiveTeamSessions(visibleIds);
    const items = await hydrateSummaries(
      ctx.db,
      active.map((s) => s.sessionId),
      true,
    );
    return { items, polled_at: ctx.now().toISOString() };
  },
  {
    async resolveAccess(ctx, input) {
      const d = await lead(ctx, input);
      if (!d.ok) {
        return d;
      }
      // At most one poll per 10 s per user and team (design 4.2).
      const key = `${ctx.principal.userId}|${d.value.teamId}`;
      const now = ctx.now().getTime();
      const prev = lastPoll.get(key);
      if (prev !== undefined && now - prev < ACTIVE_POLL_MS) {
        throw new McpToolError(
          'rate_limited',
          'Poll this team at most once every 10 seconds. Wait retry_after_s seconds, then call again.',
          {
            retry_after_s: Math.ceil((ACTIVE_POLL_MS - (now - prev)) / 1000),
          },
        );
      }
      lastPoll.set(key, now);
      if (lastPoll.size > 5000) {
        for (const [k, t] of lastPoll) {
          if (now - t > ACTIVE_POLL_MS) {
            lastPoll.delete(k);
          }
        }
      }
      return allow(d.value, d.path, [
        ...d.audit,
        {
          action: 'VIEW_SESSION',
          actorUserId: ctx.principal.userId,
          targetTeamId: d.value.teamId,
        },
      ]);
    },
  },
);
