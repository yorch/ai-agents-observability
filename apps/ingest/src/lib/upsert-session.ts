import { Prisma } from '@ai-agents-observability/db';
import { redact } from '@ai-agents-observability/redaction';
import {
  AUTONOMY_RANK,
  type Event,
  extractJiraKeyFromSources,
  type GitContext,
  mergeRunKind,
  type PermissionMode,
  type RunKindDb,
  runKindToDbEnum,
} from '@ai-agents-observability/schemas';
import pino from 'pino';

import { computeCostUsd } from './cost';
import type { PriceTableRegistry } from './price-tables';
import { SessionOwnerRaceError } from './session-scope';

// Minimal module-level logger for the rare case where git_remote_url redaction
// triggers. The ingest app builds its primary logger from config in logger.ts;
// this instance is scoped to warn+ so it never produces noise below that level.
const log = pino({ level: 'warn' });

// Strips embedded credentials from a git remote URL before it is persisted to
// sessions.git_remote_url. URLs like `https://token@github.com/...` are
// redacted to `https://[REDACTED:git-remote-url]@github.com/...` so the remote
// stays identifiable without leaking the credential. Returns null for null
// input; logs a warning when redaction actually triggers.
function redactGitRemoteUrl(url: string | null): string | null {
  if (!url) {
    return null;
  }
  // `git@github.com:org/repo` holds a login name, not a credential, but as a whole it reads
  // like an email address. So the name and the rest are redacted apart.
  const [, scheme = '', login = '', rest = url] =
    /^(ssh:\/\/|git\+ssh:\/\/)?([\w.-]+)@([^@]+)$/.exec(url) ?? [];
  const parts = login ? [redact(login), redact(rest)] : [redact(rest)];
  const text = `${scheme}${parts.map((p) => p.text).join('@')}`;
  if (text !== url) {
    log.warn({ flags: parts.flatMap((p) => p.flags) }, 'ingest.git_remote_url_redacted');
  }
  return text;
}

type RawDb = {
  $executeRaw: (query: Prisma.Sql) => Promise<number>;
  // Only used by the run_kind escalation probe below, which runs at most once
  // per batch and only for a batch carrying a non-interactive claim.
  $queryRaw: <T>(query: Prisma.Sql) => Promise<T>;
};

// Builds a SQL CASE that ranks a `mode` column by autonomy, derived from
// AUTONOMY_RANK so the SQL and TS rankings cannot drift. Unknown/legacy values
// fall back to the 'normal' rank. `col` must be a trusted raw identifier.
function MODE_RANK_SQL(col: Prisma.Sql): Prisma.Sql {
  const whens = Object.entries(AUTONOMY_RANK).map(
    ([mode, rank]) => Prisma.sql`WHEN ${mode} THEN ${rank}`,
  );
  return Prisma.sql`(CASE ${col} ${Prisma.join(whens, ' ')} ELSE ${AUTONOMY_RANK.normal} END)`;
}

type SessionAgg = {
  agentType: string;
  claudeCodeVersion: string | null;
  clearCount: number;
  compactionCount: number;
  cwd: string;
  endedAt: Date | null;
  firstTs: Date;
  gitBranch: string | null;
  gitCommit: string | null;
  githubLogin: string | null;
  githubTeam: string | null;
  gitIsDirty: boolean | null;
  gitRemoteUrl: string | null;
  hostHash: string | null;
  interruptCount: number;
  isResume: boolean;
  jiraKey: string | null;
  lastTs: Date;
  // Latest event showing the agent at work (see isWorkEvent). Decides status.
  lastWorkAt: Date | null;
  mode: string | null;
  // P13-002. Merged across the batch's events by `mergeRunKind`: the first
  // explicit non-interactive claim wins and is sticky. Absent means INTERACTIVE.
  runKind: RunKindDb;
  notificationCount: number;
  os: string | null;
  permissionDenyCount: number;
  permissionPromptCount: number;
  prCiStatus: string | null;
  primaryModel: string | null;
  prNumber: number | null;
  projectName: string | null;
  prReviewDecision: string | null;
  repoId: string | null;
  sessionId: string;
  // First subagent model of the batch: a stand-in until the main agent names its own.
  subagentModel: string | null;
  teamId: string | null;
  toolCallCount: number;
  toolErrorCount: number;
  totalCacheCreation: number;
  totalCacheRead: number;
  totalCostUsd: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  userId: string;
  userMessageCount: number;
};

function emptyAgg(sessionId: string, userId: string, event: Event): SessionAgg {
  const ts = new Date(event.ts);
  return {
    agentType: event.agent_type,
    claudeCodeVersion: event.client.claude_code_version,
    clearCount: 0,
    compactionCount: 0,
    cwd: event.session_context.cwd,
    endedAt: null,
    firstTs: ts,
    gitBranch: event.session_context.git?.branch ?? null,
    gitCommit: event.session_context.git?.commit ?? null,
    githubLogin: event.session_context.git?.github_login ?? null,
    githubTeam: event.session_context.git?.team ?? null,
    gitIsDirty: event.session_context.git?.is_dirty ?? null,
    gitRemoteUrl: redactGitRemoteUrl(event.session_context.git?.remote_url ?? null),
    hostHash: event.client.hostname_hash,
    interruptCount: 0,
    isResume: event.session_context.is_resume,
    // Extracted once per session in upsertSessions, from the effective branch
    // (event git, else batch-envelope git).
    jiraKey: null,
    lastTs: ts,
    lastWorkAt: null,
    // Representative autonomy mode = the least-supervised mode seen across the
    // session's events; accumulated in applyEvent (incl. the first event).
    mode: null,
    notificationCount: 0,
    os: event.client.os,
    permissionDenyCount: 0,
    permissionPromptCount: 0,
    prCiStatus: event.session_context.git?.pr_ci_status ?? null,
    primaryModel: null,
    prNumber: event.session_context.git?.pr_number ?? null,
    projectName: event.session_context.project_name ?? null,
    prReviewDecision: event.session_context.git?.pr_review_decision ?? null,
    repoId: null,
    runKind: runKindToDbEnum(event.session_context.run_kind),
    sessionId,
    subagentModel: null,
    teamId: null,
    toolCallCount: 0,
    toolErrorCount: 0,
    totalCacheCreation: 0,
    totalCacheRead: 0,
    totalCostUsd: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    userId,
    userMessageCount: 0,
  };
}

// `Stop` fires after every response, so a session has many of these and its end is the
// latest one. `SubagentStop` is not one: the parent agent is still working.
function isEndEvent(eventType: Event['event_type']): boolean {
  return eventType === 'Stop' || eventType === 'SessionEnd';
}

// Events that mean the session is running again after a Stop. Deliberately not "any later
// event": an idle Notification arrives a minute after the last Stop, and counting it would
// leave finished sessions ACTIVE until the sweep called them ABANDONED.
function isWorkEvent(eventType: Event['event_type']): boolean {
  return (
    eventType === 'UserPromptSubmit' || eventType === 'PreToolUse' || eventType === 'PostToolUse'
  );
}

function isRunning(agg: SessionAgg): boolean {
  return !agg.endedAt || (agg.lastWorkAt !== null && agg.lastWorkAt > agg.endedAt);
}

function applyEvent(agg: SessionAgg, event: Event, priceTables: PriceTableRegistry): void {
  const ts = new Date(event.ts);
  if (ts.getTime() > agg.lastTs.getTime()) {
    agg.lastTs = ts;
  }
  if (ts.getTime() < agg.firstTs.getTime()) {
    agg.firstTs = ts;
  }

  if (event.llm) {
    agg.totalInputTokens += event.llm.input_tokens;
    agg.totalOutputTokens += event.llm.output_tokens;
    agg.totalCacheRead += event.llm.cache_read_tokens;
    agg.totalCacheCreation += event.llm.cache_creation_tokens;
    agg.totalCostUsd += computeCostUsd(
      event.llm.model,
      event.llm.input_tokens,
      event.llm.output_tokens,
      event.llm.cache_read_tokens,
      event.llm.cache_creation_tokens,
      priceTables.resolve(event.agent_type),
      undefined,
      event.agent_type,
    );
    // The hook marks a subagent's turn with the subagent's `agent_id`, and sends those turns
    // before the parent's own.
    if (event.metadata.agent_id === undefined) {
      agg.primaryModel ??= event.llm.model;
    } else {
      agg.subagentModel ??= event.llm.model;
    }
  }

  // A session's run_kind is a property of the whole session, but only some of its
  // events may carry the claim (a SessionStart emitted before CI-environment
  // detection resolves, say). Fold every event's value in rather than trusting
  // whichever one happened to arrive first in the batch.
  agg.runKind = mergeRunKind(agg.runKind, runKindToDbEnum(event.session_context.run_kind));

  // Track the least-supervised (most autonomous) mode the session ever ran in.
  const evMode = event.session_context.mode;
  if (
    evMode &&
    (agg.mode === null || AUTONOMY_RANK[evMode] > (AUTONOMY_RANK[agg.mode as PermissionMode] ?? 1))
  ) {
    agg.mode = evMode;
  }

  if (event.event_type === 'PostToolUse' && event.tool) {
    agg.toolCallCount += 1;
    // A denied call is a denial, not an error, whatever status it carries (toolFailedSql).
    if (event.tool.exit_status !== null && event.tool.exit_status !== 0 && !event.tool.was_denied) {
      agg.toolErrorCount += 1;
    }
    if (event.tool.was_denied) {
      agg.permissionDenyCount += 1;
    }
    if (event.tool.was_interrupted) {
      agg.interruptCount += 1;
    }
  }

  if (event.event_type === 'UserPromptSubmit') {
    agg.userMessageCount += 1;
  }

  // Notification events are the moments the agent stops for the human. A
  // 'permission' notification is a permission prompt — the long-missing source
  // for permission_prompt_count (PostToolUse only carried denials before).
  if (event.event_type === 'Notification') {
    agg.notificationCount += 1;
    if (event.metadata.notification_kind === 'permission') {
      agg.permissionPromptCount += 1;
    }
  }

  if (event.event_type === 'PreCompact') {
    agg.compactionCount += 1;
  }

  if (isEndEvent(event.event_type) && (!agg.endedAt || ts > agg.endedAt)) {
    agg.endedAt = ts;
  }
  if (isWorkEvent(event.event_type) && (!agg.lastWorkAt || ts > agg.lastWorkAt)) {
    agg.lastWorkAt = ts;
  }
}

export type UpsertResult = { sessionsTouched: number };

// Atomically upserts session rows for every distinct session_id in the batch.
// On conflict, accumulates totals via `col = sessions.col + EXCLUDED.col` —
// concurrency-safe without explicit locks (see DESIGN_DOC §8.2).
export async function upsertSessions(
  db: RawDb,
  events: Event[],
  userId: string,
  repoIdByKey: Map<string, string>,
  priceTables: PriceTableRegistry,
  envelopeGit: GitContext | null = null,
  // Team-name → team_id, resolved by events.ts from synced Team rows (only for
  // unambiguous names). Turns the denormalized github_team string into a real FK.
  teamIdByName: Map<string, string> = new Map(),
  // Known Jira project codes (configured ∪ synced); null = accept any key shape.
  jiraProjectAllowlist: ReadonlySet<string> | null = null,
): Promise<UpsertResult> {
  if (events.length === 0) {
    return { sessionsTouched: 0 };
  }

  const bySession = new Map<string, SessionAgg>();
  for (const ev of events) {
    let agg = bySession.get(ev.session_id);
    if (!agg) {
      agg = emptyAgg(ev.session_id, userId, ev);
      // Fall back to the batch envelope's git context when an individual
      // event has none — early SessionStart events often capture before cwd
      // git resolution, but events.ts has already upserted the Repo row
      // (and registered it in repoIdByKey) from the envelope.
      const git = ev.session_context.git ?? envelopeGit;
      // Session-level ticket attribution: same extraction rules as PR-side
      // P5-004, so a session links to its Jira key even without a PR.
      agg.jiraKey = extractJiraKeyFromSources(jiraProjectAllowlist, git?.branch);
      if (git?.owner && git?.repo) {
        agg.repoId = repoIdByKey.get(`${git.owner}/${git.repo}`) ?? null;
        if (!agg.gitBranch && git.branch) {
          agg.gitBranch = git.branch;
        }
        if (!agg.gitCommit && git.commit) {
          agg.gitCommit = git.commit;
        }
        if (!agg.gitRemoteUrl && git.remote_url) {
          agg.gitRemoteUrl = redactGitRemoteUrl(git.remote_url);
        }
        if (agg.gitIsDirty === null) {
          agg.gitIsDirty = git.is_dirty;
        }
        if (!agg.prNumber && git.pr_number !== null) {
          agg.prNumber = git.pr_number;
        }
      }
      if (agg.githubTeam) {
        agg.teamId = teamIdByName.get(agg.githubTeam) ?? null;
      }
      bySession.set(ev.session_id, agg);
    }
    applyEvent(agg, ev, priceTables);
  }

  const rows = Array.from(bySession.values()).map(
    (a) => Prisma.sql`(
      ${a.sessionId}::uuid,
      ${a.userId}::uuid,
      ${a.agentType}::"AgentType",
      ${a.firstTs},
      ${a.lastTs},
      ${a.endedAt},
      ${isRunning(a) ? 'ACTIVE' : 'COMPLETED'}::"SessionStatus",
      ${a.isResume},
      ${a.compactionCount},
      ${a.clearCount},
      ${a.hostHash},
      ${a.claudeCodeVersion},
      ${a.os},
      ${a.cwd},
      ${a.repoId}::uuid,
      ${a.gitBranch},
      ${a.gitCommit},
      ${a.gitRemoteUrl},
      ${a.gitIsDirty},
      ${a.prNumber},
      ${a.prCiStatus},
      ${a.prReviewDecision},
      ${a.githubLogin},
      ${a.githubTeam},
      ${a.teamId}::uuid,
      ${a.projectName},
      ${a.jiraKey},
      ${a.mode},
      ${a.runKind}::"RunKind",
      ${a.totalInputTokens},
      ${a.totalOutputTokens},
      ${a.totalCacheRead},
      ${a.totalCacheCreation},
      ${a.totalCostUsd},
      ${a.toolCallCount},
      ${a.toolErrorCount},
      ${a.permissionPromptCount},
      ${a.permissionDenyCount},
      ${a.interruptCount},
      ${a.userMessageCount},
      ${a.notificationCount},
      ${a.primaryModel ?? a.subagentModel}
    )`,
  );

  // P13-002 reconciliation, step 1 of 2 — read *before* the upsert, because what
  // matters is whether this batch is the moment the persisted value changes.
  //
  // A batch carrying a CI/EVAL claim is not itself news: for a long CI session
  // every batch after the first carries the same claim, and the session's
  // run_kind has been correct since that first one. Only the transition needs a
  // fixup, so this asks which of the claimed sessions are *already* recorded as
  // non-interactive; those are skipped below. A session with no row yet counts
  // as a transition — this batch's own events may have been written with the
  // wire default before the claim was merged.
  const claiming = Array.from(bySession.values()).filter((a) => a.runKind !== 'INTERACTIVE');
  const alreadyEscalated = new Set<string>();
  if (claiming.length > 0) {
    const claimedIds = Prisma.join(claiming.map((a) => Prisma.sql`${a.sessionId}::uuid`));
    // run-kind-exempt: this is the ingest WRITE path that establishes run_kind
    // in the first place (see the file-level P13-002 note above). It reads
    // sessions.run_kind to decide whether *this batch* is the moment a session
    // transitions to non-interactive — the value being checked here is the
    // fact under construction, not something to filter by.
    const settled = await db.$queryRaw<{ session_id: string }[]>(Prisma.sql`
      SELECT session_id::text AS session_id
      FROM sessions
      WHERE session_id IN (${claimedIds})
        AND run_kind <> 'INTERACTIVE'::"RunKind"
    `);
    for (const row of settled) {
      alreadyEscalated.add(row.session_id);
    }
  }

  // The batch's latest work event per session. Not a column, so the status rule below
  // reads it from here rather than from EXCLUDED.
  const batchWork = Prisma.join(
    Array.from(bySession.values()).map(
      (a) => Prisma.sql`(${a.sessionId}::uuid, ${a.lastWorkAt}::timestamptz)`,
    ),
  );

  const affected = await db.$executeRaw(Prisma.sql`
    INSERT INTO sessions (
      session_id, user_id, agent_type,
      started_at, last_event_at, ended_at, status,
      is_resume, compaction_count, clear_count,
      host_hash, claude_code_version, os, cwd, repo_id,
      git_branch, git_commit, git_remote_url, git_is_dirty, pr_number,
      pr_ci_status, pr_review_decision,
      github_login, github_team, team_id, project_name, jira_key, mode, run_kind,
      total_input_tokens, total_output_tokens, total_cache_read, total_cache_creation,
      total_cost_usd, tool_call_count, tool_error_count,
      permission_prompt_count, permission_deny_count, interrupt_count,
      user_message_count, notification_count, primary_model
    ) VALUES ${Prisma.join(rows)}
    ON CONFLICT (session_id) DO UPDATE SET
      last_event_at        = GREATEST(sessions.last_event_at, EXCLUDED.last_event_at),
      -- The latest end event wins (GREATEST ignores NULLs).
      ended_at             = GREATEST(sessions.ended_at, EXCLUDED.ended_at),
      -- Status follows ended_at: work after the latest end reopens the session, and a
      -- later end closes it again. The last_event_at test keeps a late-delivered old
      -- batch from closing a session that has already moved on.
      status               = CASE
                               WHEN (SELECT w.last_work_at
                                     FROM (VALUES ${batchWork}) AS w (session_id, last_work_at)
                                     WHERE w.session_id = sessions.session_id)
                                  > COALESCE(GREATEST(sessions.ended_at, EXCLUDED.ended_at), '-infinity')
                                 THEN 'ACTIVE'::"SessionStatus"
                               WHEN EXCLUDED.ended_at > COALESCE(sessions.ended_at, '-infinity')
                                    AND EXCLUDED.ended_at >= sessions.last_event_at
                                 THEN 'COMPLETED'::"SessionStatus"
                               ELSE sessions.status
                             END,
      total_input_tokens   = sessions.total_input_tokens + EXCLUDED.total_input_tokens,
      total_output_tokens  = sessions.total_output_tokens + EXCLUDED.total_output_tokens,
      total_cache_read     = sessions.total_cache_read + EXCLUDED.total_cache_read,
      total_cache_creation = sessions.total_cache_creation + EXCLUDED.total_cache_creation,
      total_cost_usd       = sessions.total_cost_usd + EXCLUDED.total_cost_usd,
      tool_call_count      = sessions.tool_call_count + EXCLUDED.tool_call_count,
      tool_error_count     = sessions.tool_error_count + EXCLUDED.tool_error_count,
      permission_prompt_count = sessions.permission_prompt_count + EXCLUDED.permission_prompt_count,
      permission_deny_count = sessions.permission_deny_count + EXCLUDED.permission_deny_count,
      interrupt_count      = sessions.interrupt_count + EXCLUDED.interrupt_count,
      user_message_count   = sessions.user_message_count + EXCLUDED.user_message_count,
      notification_count   = sessions.notification_count + EXCLUDED.notification_count,
      compaction_count     = sessions.compaction_count + EXCLUDED.compaction_count,
      -- Keep the least-supervised (highest autonomy rank) mode seen across batches.
      mode                 = CASE
                               WHEN EXCLUDED.mode IS NULL THEN sessions.mode
                               WHEN sessions.mode IS NULL THEN EXCLUDED.mode
                               WHEN ${MODE_RANK_SQL(Prisma.raw('EXCLUDED.mode'))}
                                  > ${MODE_RANK_SQL(Prisma.raw('sessions.mode'))}
                                 THEN EXCLUDED.mode
                               ELSE sessions.mode
                             END,
      -- The first model wins, except that one a subagent used gives way to the main agent's
      -- first model. This batch's events are already stored, so the table can tell. The
      -- probes run only when the batch brings a different model.
      primary_model        = CASE
                               WHEN sessions.primary_model IS NULL THEN EXCLUDED.primary_model
                               WHEN EXCLUDED.primary_model <> sessions.primary_model
                                    AND EXISTS (
                                      -- run-kind-exempt: the write path, one session by id.
                                      SELECT 1 FROM events e
                                      WHERE e.session_id = sessions.session_id
                                        AND e.model = sessions.primary_model
                                        AND e.metadata->>'agent_id' IS NOT NULL)
                                 THEN COALESCE(
                                   (SELECT e.model FROM events e
                                    WHERE e.session_id = sessions.session_id
                                      AND e.model IS NOT NULL
                                      AND e.metadata->>'agent_id' IS NULL
                                    ORDER BY e.ts LIMIT 1),
                                   sessions.primary_model)
                               ELSE sessions.primary_model
                             END,
      repo_id              = COALESCE(sessions.repo_id, EXCLUDED.repo_id),
      pr_ci_status         = COALESCE(sessions.pr_ci_status, EXCLUDED.pr_ci_status),
      pr_review_decision   = COALESCE(sessions.pr_review_decision, EXCLUDED.pr_review_decision),
      github_login         = COALESCE(sessions.github_login, EXCLUDED.github_login),
      github_team          = COALESCE(sessions.github_team, EXCLUDED.github_team),
      team_id              = COALESCE(sessions.team_id, EXCLUDED.team_id),
      project_name         = COALESCE(sessions.project_name, EXCLUDED.project_name),
      jira_key             = COALESCE(sessions.jira_key, EXCLUDED.jira_key),
      -- P13-002 merge rule, mirroring mergeRunKind() in packages/schemas. run_kind
      -- was previously in the INSERT list but absent here, so the very first batch
      -- pinned it forever: a session whose SessionStart landed before CI detection
      -- resolved stayed INTERACTIVE while every one of its events said CI, and it
      -- counted toward that user's cost and session totals for good.
      -- INTERACTIVE is the wire default, so it is the only value safe to overwrite;
      -- an explicit CI/EVAL claim is sticky and a later defaulted INTERACTIVE must
      -- never promote a pipeline run back into the human aggregates.
      run_kind             = CASE
                               WHEN sessions.run_kind = 'INTERACTIVE'::"RunKind"
                                 THEN EXCLUDED.run_kind
                               ELSE sessions.run_kind
                             END
    -- Callers resolve ids with resolveSessionIds() first; this is the backstop for
    -- another user claiming one in between.
    WHERE sessions.user_id = EXCLUDED.user_id
  `);
  if (affected < bySession.size) {
    throw new SessionOwnerRaceError();
  }

  // Step 2 of 2. Keep events.run_kind (denormalized at ingest, and read without a
  // sessions join on most paths) in step with the row above. Only the escalating
  // case can disagree — events already written as a defaulted INTERACTIVE before
  // the claim arrived — so this runs only for sessions that just *became*
  // non-interactive, and touches only rows that actually differ. Bounded by the
  // session's own time span so the hypertable can exclude chunks rather than
  // scanning every one.
  //
  // Gating on the transition rather than on "this batch is non-interactive" is
  // what keeps a long CI session cheap: the window this statement scans grows
  // with the session, so re-running it per batch cost roughly O(n²) in the
  // session's own event count to re-confirm rows that were already correct.
  const escalated = claiming.filter((a) => !alreadyEscalated.has(a.sessionId));
  if (escalated.length > 0) {
    const ids = Prisma.join(escalated.map((a) => Prisma.sql`${a.sessionId}::uuid`));
    // run-kind-exempt: still the write path. This propagates the session's
    // just-settled run_kind onto its own already-written events rows — it is
    // the mechanism that keeps events.run_kind in step with sessions.run_kind,
    // not a read that should be scoped to interactive rows.
    // events.run_kind is TEXT and sessions.run_kind an enum; Postgres will not compare them
    // without the cast.
    await db.$executeRaw(Prisma.sql`
      UPDATE events e
      SET run_kind = s.run_kind::text
      FROM sessions s
      WHERE s.session_id = e.session_id
        AND e.session_id IN (${ids})
        AND e.ts >= s.started_at
        AND e.ts <= s.last_event_at
        AND e.run_kind IS DISTINCT FROM s.run_kind::text
    `);
  }

  return { sessionsTouched: affected };
}
