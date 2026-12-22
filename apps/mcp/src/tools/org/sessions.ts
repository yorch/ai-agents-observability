import {
  type AuditIntent,
  allow,
  canViewIndividuals,
  type Decision,
  decideOrgSessionAccess,
  decideOrgTranscriptContent,
  deny,
} from '@ai-agents-observability/access';
import type { PrismaClient } from '@ai-agents-observability/db';
import { countDistinctToolCalls } from '@ai-agents-observability/queries/audit-queries';
import {
  orgViewIsHidden,
  type SessionSearchFilters,
  searchSessions,
  searchTranscripts,
} from '@ai-agents-observability/queries/org-queries';
import { getOrgSearchCounts } from '@ai-agents-observability/queries/page-queries/org';
import {
  getSessionOrgContext,
  type SessionOrgContext,
} from '@ai-agents-observability/queries/sessions-queries';
import {
  hiddenBecause,
  hiddenNote,
  shownRows,
} from '@ai-agents-observability/queries/small-groups';
import {
  asUntrusted,
  orgCompareSessions,
  orgGetSession,
  orgGetSessionTranscript,
  orgSearchSessions,
  orgSearchTranscripts,
  parseDayBound,
} from '@ai-agents-observability/schemas';

import { defineTool, McpToolError, type ToolCtx } from '../registry';
import { type Include, loadSessionDetail, type OwnerInfo } from './session-detail';
import { emptyPanel, hydrateSummaries, isUuid, pageBy, personRef, toPanel } from './shared';
import { transcriptPage } from './transcripts';

type SessionAccess = 'admin' | 'grant';
type Authorised = { access: SessionAccess; context: SessionOrgContext };

function ownerOf(c: SessionOrgContext): OwnerInfo {
  return { displayName: c.displayName, ownerLogin: c.ownerLogin, ownerUserId: c.ownerUserId };
}

/**
 * One session through `resolveOrgSessionAccess`: ORG_ADMIN, or any user with an active
 * covering grant. A malformed id, a missing session and a forbidden one are all
 * `not_found` (404 parity with the web page, which never says which).
 */
async function authoriseSession(
  ctx: ToolCtx,
  sessionId: string,
): Promise<
  | {
      ok: true;
      authorised: Authorised;
      path: 'admin_bypass' | 'grant';
      audit: readonly AuditIntent[];
    }
  | { ok: false }
> {
  if (!isUuid(sessionId)) {
    return { ok: false };
  }
  const context = await getSessionOrgContext(sessionId);
  if (!context) {
    return { ok: false };
  }
  const decision = await decideOrgSessionAccess(ctx.db, ctx.principal, {
    ownerUserId: context.ownerUserId,
    sessionId,
  });
  if (!decision.ok) {
    return { ok: false };
  }
  return {
    audit: decision.audit,
    authorised: { access: decision.value, context },
    ok: true,
    path: decision.path === 'admin_bypass' ? 'admin_bypass' : 'grant',
  };
}

// ── org_get_session ──────────────────────────────────────────────────────────

export const orgGetSessionTool = defineTool(
  orgGetSession,
  async (ctx, input) => {
    const { context } = ctx.access as Authorised;
    return loadSessionDetail(
      ownerOf(context),
      input.session_id,
      input.include as Include[] | undefined,
    );
  },
  {
    async resolveAccess(ctx, input): Promise<Decision<Authorised>> {
      const r = await authoriseSession(ctx, input.session_id);
      return r.ok ? allow(r.authorised, r.path, r.audit) : deny('not_found');
    },
  },
);

// ── org_compare_sessions ─────────────────────────────────────────────────────

type CompareAccess = { sessions: { id: string; owner: OwnerInfo }[] };

const COMPARE_METRICS = [
  'cost_usd',
  'input_tokens',
  'output_tokens',
  'tool_calls',
  'turns',
  'friction_score',
  'duration_seconds',
] as const;

export const orgCompareSessionsTool = defineTool(
  orgCompareSessions,
  async (ctx, input) => {
    const { sessions } = ctx.access as CompareAccess;
    const details = await Promise.all(
      sessions.map((s) => loadSessionDetail(s.owner, s.id, ['tools'])),
    );
    const num = (v: string) => Number(v);
    const deltaRows = COMPARE_METRICS.map((metric) => {
      const row: Record<string, unknown> = { metric };
      details.forEach((d, i) => {
        const s = d.session;
        const value =
          metric === 'friction_score'
            ? s.friction_score
            : metric === 'duration_seconds'
              ? s.ended_at
                ? Math.round((Date.parse(s.ended_at) - Date.parse(s.started_at)) / 1000)
                : null
              : metric === 'tool_calls' || metric === 'turns'
                ? s[metric]
                : num(s[metric]);
        row[`s${i + 1}`] = value;
      });
      return row;
    });
    const toolNames = new Map<string, Record<string, unknown>>();
    details.forEach((d, i) => {
      for (const t of d.tools ?? []) {
        const row = toolNames.get(t.name.value) ?? { tool: t.name.value };
        row[`s${i + 1}_calls`] = t.calls;
        row[`s${i + 1}_errors`] = t.errors;
        toolNames.set(t.name.value, row);
      }
    });
    const mix = [...toolNames.values()].map((row) => {
      const filled = { ...row };
      details.forEach((_d, i) => {
        filled[`s${i + 1}_calls`] ??= 0;
        filled[`s${i + 1}_errors`] ??= 0;
      });
      return filled;
    });
    void input;
    return {
      deltas: toPanel(
        'compare_deltas',
        deltaRows,
        'Columns s1..sN follow the order of session_ids.',
      ),
      sessions: details.map((detail, i) => ({
        detail,
        session_id: (sessions[i] as { id: string }).id,
      })),
      ...(mix.length > 0 ? { tool_mix: toPanel('compare_tool_mix', mix) } : {}),
    };
  },
  {
    async resolveAccess(ctx, input): Promise<Decision<CompareAccess>> {
      const ids = input.session_ids;
      if (new Set(ids).size !== ids.length) {
        throw new McpToolError(
          'invalid_input',
          'session_ids has a duplicate. Send two to four different session ids.',
        );
      }
      const checked: { id: string; owner: OwnerInfo }[] = [];
      const audit: AuditIntent[] = [];
      let allAdmin = true;
      for (const id of ids) {
        const r = await authoriseSession(ctx, id);
        // Every session is checked on its own; one refusal refuses the call without saying which.
        if (!r.ok) {
          return deny('not_found');
        }
        checked.push({ id, owner: ownerOf(r.authorised.context) });
        audit.push(...r.audit);
        allAdmin &&= r.path === 'admin_bypass';
      }
      return allow({ sessions: checked }, allAdmin ? 'admin_bypass' : 'grant', audit);
    },
  },
);

// ── org_get_session_transcript ───────────────────────────────────────────────

type OrgTranscriptAccess = { ownerUserId: string; s3Key: string };

export const orgGetSessionTranscriptTool = defineTool(
  orgGetSessionTranscript,
  async (ctx, input) => {
    const access = ctx.access as OrgTranscriptAccess;
    return transcriptPage(ctx, {
      cursor: input.cursor,
      key: access.s3Key,
      maxBytes: input.max_bytes,
      sessionId: input.session_id,
      signal: ctx.signal,
    });
  },
  {
    async resolveAccess(ctx, input): Promise<Decision<OrgTranscriptAccess>> {
      const r = await authoriseSession(ctx, input.session_id);
      if (!r.ok) {
        return deny('not_found');
      }
      const { access, context } = r.authorised;
      // Admin path: the owner's org transcript opt-in OR a written justification (never
      // defaulted). Grant path: the approved grant is itself the authorisation.
      const content = decideOrgTranscriptContent(access, {
        actorUserId: ctx.principal.userId,
        ownerSharesTranscriptsWithOrg: context.shareTranscriptsWithOrg,
        ownerUserId: context.ownerUserId,
        rawJustification: input.justification ?? null,
        sessionId: input.session_id,
      });
      if (!content.ok) {
        throw new McpToolError(
          'forbidden',
          'This transcript is not shared with the organisation. Ask the user why they need it, then call again with justification (10 to 1000 characters). The owner can read it.',
        );
      }
      if (!context.transcriptS3Key) {
        return deny('not_found');
      }
      return allow(
        { ownerUserId: context.ownerUserId, s3Key: context.transcriptS3Key },
        r.path,
        content.audit,
      );
    },
  },
);

// ── org_search_sessions ──────────────────────────────────────────────────────

const JIRA_KEY = /^[A-Za-z][A-Za-z0-9]+-\d+$/;
const SEARCH_PAGE_SIZE = 50;
const SEARCH_FILTERS = [
  'agent_type',
  'band',
  'cursor',
  'from',
  'query',
  'repo',
  'shape',
  'to',
] as const;

export const orgSearchSessionsTool = defineTool(orgSearchSessions, async (ctx, input) => {
  const admin = canViewIndividuals(ctx.principal.orgRole);
  // Individual rows name their owner, so they also need the scope every other tool that
  // reads one person's session needs; `org:read` alone was consented to as aggregates.
  if (!admin || !ctx.principal.channel.scopes.has('org:sessions')) {
    // The totals are not filtered. Answering a filtered question with them would mislead,
    // and filtering them could narrow a count to one person.
    if (SEARCH_FILTERS.some((k) => input[k] !== undefined)) {
      throw new McpToolError(
        'invalid_input',
        admin
          ? 'Filters apply to individual sessions, which need the org:sessions permission. Reconnect and tick it, or call without filters for org totals.'
          : 'Filters apply to individual sessions, which only an org admin can list. Call without filters for org totals.',
      );
    }
    const reason = admin ? 'Individual sessions need the org:sessions permission.' : undefined;
    // These counts have no period, so neither has the question who is behind them.
    if (await orgViewIsHidden(new Date(0), false)) {
      const hint = [hiddenBecause('have recorded sessions'), reason].filter(Boolean).join(' ');
      return { aggregates: emptyPanel('search_facets', hint), mode: 'aggregate' as const };
    }
    const { agents, shapes } = await getOrgSearchCounts(false);
    const rows = [
      ...shownRows(agents).map((f) => ({ facet: 'agent', sessions: f.count, value: f.name })),
      ...shownRows(shapes).map((f) => ({ facet: 'shape', sessions: f.count, value: f.name })),
    ];
    const notes = [reason, hiddenNote(agents.hidden, 'agent'), hiddenNote(shapes.hidden, 'shape')];
    return {
      aggregates: toPanel('search_facets', rows, notes.filter(Boolean).join(' ') || undefined),
      mode: 'aggregate' as const,
    };
  }
  if (input.query !== undefined && !JIRA_KEY.test(input.query)) {
    throw new McpToolError(
      'invalid_input',
      'query must be a ticket key such as PROJ-123; use org_search_transcripts for text.',
    );
  }
  let repoId: string | undefined;
  if (input.repo) {
    const slash = input.repo.indexOf('/');
    const repo = await ctx.db.repo.findFirst({
      select: { id: true },
      where:
        slash > 0
          ? { githubName: input.repo.slice(slash + 1), githubOwner: input.repo.slice(0, slash) }
          : { githubName: input.repo },
    });
    if (!repo) {
      return {
        mode: 'individual' as const,
        sessions: { items: [], next_cursor: null, truncated: false },
      };
    }
    repoId = repo.id;
  }
  const date = (v: string | undefined, bound: 'start' | 'end') => {
    if (v === undefined) {
      return undefined;
    }
    const d = parseDayBound(v, bound);
    if (!d) {
      throw new McpToolError(
        'invalid_input',
        'from and to must be ISO dates, such as 2026-01-31 or 2026-01-31T09:00:00Z.',
      );
    }
    return d;
  };
  const base: SessionSearchFilters = {
    agentTypes: input.agent_type ? [input.agent_type] : undefined,
    dateFrom: date(input.from, 'start'),
    dateTo: date(input.to, 'end'),
    frictionBand: input.band,
    jiraKey: input.query,
    repoId,
    shapeLabels: input.shape ? [input.shape] : undefined,
  };
  const { items, next } = await pageBy(
    ctx,
    input.cursor,
    input.limit,
    SEARCH_PAGE_SIZE,
    async (page) => {
      const res = await searchSessions({ ...base, page }, true);
      return { rows: res.results, total: res.total };
    },
  );
  return {
    mode: 'individual' as const,
    sessions: {
      items: await hydrateSummaries(
        ctx.db,
        items.map((r) => r.sessionId),
        true,
      ),
      next_cursor: next,
      truncated: false,
    },
  };
});

// ── org_search_transcripts ───────────────────────────────────────────────────

/**
 * Daily transcript-search cap, DURABLE: the number of distinct calls this actor made to this
 * tool in the last 24 h, counted from `audit_log` through `countDistinctToolCalls`.
 *
 * What is counted is the SERVER-MINTED request id on the audit context row (a caller's
 * `X-Request-Id` is never stored there, see `lib/request-meta.ts`), so a caller cannot
 * collapse many calls into one.
 *
 * The call-start row is written BEFORE the search runs, in the same transaction as the count
 * and under a per-actor `pg_advisory_xact_lock`, so (a) a call that errors or times out still
 * counts, and (b) concurrent calls by one actor are serialised: each sees every earlier
 * call's row, so the cap holds exactly (no check-then-act overshoot). The lock is held only
 * for one indexed count plus one insert. The lock is per actor, so other admins are never
 * blocked. If the count cannot be read the call is refused (fail closed).
 */
const DAILY_CAP = 200;
const DAY_MS = 86_400_000;

/**
 * Inside the reservation transaction: take the per-actor advisory lock, then refuse when the
 * actor already made `cap` calls in the last 24 h. Exported for the real-Postgres test.
 */
export async function enforceTranscriptSearchCap(
  tx: PrismaClient,
  actorUserId: string,
  now: Date,
  cap: number = DAILY_CAP,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${orgSearchTranscripts.name}:${actorUserId}`}, 0))`;
  const used = await countDistinctToolCalls(tx, {
    action: 'VIEW_TRANSCRIPT',
    actorUserId,
    since: new Date(now.getTime() - DAY_MS),
    toolName: orgSearchTranscripts.name,
  });
  if (used >= cap) {
    throw new McpToolError(
      'rate_limited',
      'Daily transcript search limit reached (200 in 24 hours). Try again later, or open known sessions with org_get_session_transcript.',
      {
        retry_after_s: 3600,
      },
    );
  }
}

type OwnerRow = { user: Parameters<typeof personRef>[1]; userId: string };

/** Test seam kept for callers that reset between cases; the cap itself holds no process state. */
export function resetTranscriptSearchCaps(): void {}

export const orgSearchTranscriptsTool = defineTool(orgSearchTranscripts, async (ctx, input) => {
  // Reserve the call (lock, count, call-start audit row) BEFORE the expensive search.
  await ctx.reserveAuditRead({ action: 'VIEW_TRANSCRIPT' }, (tx) =>
    enforceTranscriptSearchCap(tx, ctx.principal.userId, ctx.now()),
  );
  const results = await searchTranscripts(input.query, true, input.limit);
  const ids = [...new Set(results.map((r) => r.sessionId))];
  const owners = new Map<string, OwnerRow>();
  if (ids.length > 0) {
    // run-kind-exempt: ownership lookup for sessions a guarded search already returned.
    const rows = await ctx.allRunsDb('owners of already-selected search results').session.findMany({
      select: {
        sessionId: true,
        user: { select: { displayName: true, email: true, githubLogin: true } },
        userId: true,
      },
      where: { sessionId: { in: ids } },
    });
    for (const r of rows) {
      owners.set(r.sessionId, r);
    }
  }
  // One audit row per distinct session returned, written BEFORE the excerpts are
  // returned (the call-start row above already records a search that found nothing).
  for (const id of ids) {
    await ctx.auditRead({
      action: 'VIEW_TRANSCRIPT',
      targetSessionId: id,
      ...(owners.has(id) ? { targetUserId: owners.get(id)?.userId } : {}),
    });
  }
  const n = results.length;
  return {
    items: results.map((r, i) => {
      const owner = owners.get(r.sessionId);
      return {
        excerpt: asUntrusted(r.excerpt),
        ...(owner ? { owner: personRef(owner.userId, owner.user) } : {}),
        // The search exposes no relevance number; the score is the result's rank (1 = best).
        score: n > 0 ? (n - i) / n : 0,
        session_id: r.sessionId,
        turn_index: r.messageIdx,
      };
    }),
    truncated: n >= input.limit,
  };
});
