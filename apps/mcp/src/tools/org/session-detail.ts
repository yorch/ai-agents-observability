import {
  getSession,
  getSessionEvents,
  getSessionModelBreakdown,
  getSessionSkills,
  getSessionToolBreakdown,
  getSessionVisuals,
  type SessionDetail as SessionRecord,
} from '@ai-agents-observability/queries/sessions-queries';
import {
  asUntrusted,
  type SESSION_INCLUDES,
  type SessionDetail,
  type SessionSummary,
} from '@ai-agents-observability/schemas';
import type { z } from 'zod';

import { McpToolError } from '../registry';
import { personRef, toPanel } from './shared';

type DetailOut = z.infer<typeof SessionDetail>;
type Summary = z.infer<typeof SessionSummary>;
export type Include = (typeof SESSION_INCLUDES)[number];

const SHAPES = new Set([
  'exploratory',
  'focused-edit',
  'debugging',
  'planning',
  'multi-tool',
  'minimal',
]);
const EVENT_CAP = 200;

/**
 * Includes that expose the owner's private annotations (`feedback`, `shares`) or are not
 * available for another person's session (`scores`, `prs`) are accepted and ignored: they
 * are owner-scoped, and the schema keeps them optional.
 */
const SUPPORTED: ReadonlySet<Include> = new Set(['events', 'models', 'tools', 'skills', 'visuals']);

export type OwnerInfo = {
  displayName: string | null;
  ownerLogin: string | null;
  ownerUserId: string;
};

export function summaryOfRecord(s: SessionRecord, owner: OwnerInfo | null): Summary {
  return {
    agent_type: s.agentType as Summary['agent_type'],
    branch: s.branch ? asUntrusted(s.branch) : null,
    cost_usd: String(Number.isFinite(s.costUsd) ? s.costUsd : 0),
    ended_at: s.endedAt ? s.endedAt.toISOString() : null,
    friction_score: s.frictionScore,
    input_tokens: s.inputTokens.toString(),
    output_tokens: s.outputTokens.toString(),
    ...(owner
      ? {
          owner: personRef(owner.ownerUserId, {
            displayName: owner.displayName,
            githubLogin: owner.ownerLogin,
          }),
        }
      : {}),
    repo: s.repoName ? asUntrusted(s.repoName) : null,
    session_id: s.sessionId,
    shape: s.shapeLabel && SHAPES.has(s.shapeLabel) ? (s.shapeLabel as Summary['shape']) : null,
    started_at: s.startedAt.toISOString(),
    status: s.status as Summary['status'],
    title: null,
    tool_calls: s.toolCallCount,
    turns: s.userMessageCount,
  };
}

/**
 * Detail of ONE session whose access the caller has already decided (and audited). Reads
 * go through `packages/queries`, scoped by the owner id, never by an argument.
 */
export async function loadSessionDetail(
  owner: OwnerInfo,
  sessionId: string,
  include: readonly Include[] | undefined,
): Promise<DetailOut> {
  const session = await getSession(owner.ownerUserId, sessionId);
  if (!session) {
    throw new McpToolError('not_found', 'Session not found. Use a session_id from a session list.');
  }
  const want = new Set((include ?? []).filter((i) => SUPPORTED.has(i)));
  const uid = owner.ownerUserId;
  const [events, models, tools, skills, visuals] = await Promise.all([
    want.has('events') ? getSessionEvents(uid, sessionId) : null,
    want.has('models') ? getSessionModelBreakdown(uid, sessionId) : null,
    want.has('tools') ? getSessionToolBreakdown(uid, sessionId) : null,
    want.has('skills') ? getSessionSkills(uid, sessionId) : null,
    want.has('visuals') ? getSessionVisuals(uid, sessionId) : null,
  ]);
  const out: DetailOut = { session: summaryOfRecord(session, owner) };
  if (events) {
    out.events = {
      items: events.slice(0, EVENT_CAP).map((e, i) => ({
        cost_usd: null,
        duration_ms: null,
        event_id: `${sessionId}:${i}`,
        event_type: e.eventType,
        occurred_at: e.ts.toISOString(),
        success: e.toolWasDenied === null ? null : !e.toolWasDenied,
        tool_name: e.toolName ? asUntrusted(e.toolName) : null,
      })),
      truncated: events.length > EVENT_CAP,
    };
  }
  if (models) {
    out.models = models.map((m) => ({
      calls: m.calls,
      input_tokens: m.inputTokens.toString(),
      model: asUntrusted(m.model),
      output_tokens: m.outputTokens.toString(),
    }));
  }
  if (tools) {
    out.tools = tools.tools.map((t) => ({
      calls: t.callCount,
      errors: t.errorCount,
      name: asUntrusted(t.toolName),
    }));
  }
  if (skills) {
    out.skills = skills.map((s) => ({
      calls: s.useCount,
      kind: s.slashCommand ? 'slash' : 'skill',
      name: asUntrusted(s.skillName),
    }));
  }
  if (visuals) {
    out.visuals = [toPanel('visuals', visuals)];
  }
  return out;
}
