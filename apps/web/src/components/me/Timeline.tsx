import type { ReactNode } from 'react';
import { ArrowLeftIcon, ArrowRightIcon } from '@/components/icons';
import { Card, cx, TONE_TEXT } from '@/components/ui';
import { frictionBadge } from '@/lib/effectiveness';
import { fmtDateTime, fmtDurationSec, fmtFriction, fmtTimeUtc } from '@/lib/fmt';
import {
  SESSION_EVENTS_LIMIT,
  type SessionDetail,
  type SessionEvent,
} from '@/lib/sessions-queries';
import { ShapeBadge } from './shape';

function Stat({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-xs text-text-3">{label}</span>
      <span className="text-sm text-text-2 font-mono">{value}</span>
    </div>
  );
}

// Human-friendly label for the PR's last review decision (captured on the session
// from GitHub webhook context; surfaced here rather than left unused).
function reviewDecisionLabel(decision: string): ReactNode {
  const map: Record<string, { cls: string; text: string }> = {
    APPROVED: { cls: 'text-good', text: 'approved' },
    CHANGES_REQUESTED: { cls: 'text-warn', text: 'changes requested' },
    REVIEW_REQUIRED: { cls: 'text-text-3', text: 'review required' },
  };
  const m = map[decision];
  return m ? <span className={m.cls}>{m.text}</span> : decision;
}

function describeEvent(ev: SessionEvent): {
  color: string;
  label: ReactNode;
  /** A denied or failed tool call: the row takes the crit tone. */
  problem?: boolean;
  sublabel?: string | undefined;
} {
  if (ev.eventType === 'SessionStart') {
    return { color: 'bg-accent', label: 'Session started' };
  }
  // `Stop` fires at the end of every agent response (TURN_END_EVENT_TYPE in
  // packages/schemas cost-attribution) — only `SessionEnd` ends the session.
  if (ev.eventType === 'SessionEnd') {
    return { color: 'bg-text-3', label: 'Session ended' };
  }
  if (ev.eventType === 'Stop') {
    return { color: 'bg-border-strong', label: 'Response finished' };
  }
  if (ev.eventType === 'SubagentStop') {
    return {
      color: 'bg-text-3',
      label: 'Subagent finished',
      sublabel: ev.subagentType ?? undefined,
    };
  }
  if (ev.eventType === 'PreCompact') {
    return { color: 'bg-series-none', label: 'Context compacted' };
  }
  if (ev.eventType === 'PreToolUse' || ev.eventType === 'PostToolUse') {
    const tool = ev.toolName ?? ev.mcpTool ?? '?';
    const denied = ev.toolWasDenied;
    const failed = !denied && ev.toolFailed;
    const label = (
      <span className="inline-flex items-center gap-1.5">
        {ev.eventType === 'PreToolUse' ? <ArrowRightIcon size={12} /> : <ArrowLeftIcon size={12} />}
        {tool}
      </span>
    );
    const color =
      denied || failed
        ? 'bg-crit'
        : ev.eventType === 'PostToolUse'
          ? 'bg-accent-muted'
          : 'bg-accent';
    const via = ev.mcpServer ? `via ${ev.mcpServer}` : undefined;
    const sublabel = denied ? 'denied' : failed ? ['failed', via].filter(Boolean).join(' · ') : via;
    return { color, label, problem: Boolean(denied || failed), sublabel };
  }
  if (ev.eventType === 'UserPromptSubmit') {
    return {
      color: 'bg-series-1',
      label: ev.slashCommand ? `/${ev.slashCommand}` : 'User message',
    };
  }
  if (ev.eventType === 'Notification') {
    return { color: 'bg-series-4', label: 'Notification' };
  }
  if (ev.eventType === 'HookEventsDropped') {
    // Synthetic, emitted by the capture hook (any agent) to report events it could not queue.
    // Not an agent action: ingest's session counters (tool calls, messages) ignore it.
    return {
      color: 'bg-warn',
      label: 'Capture dropped events',
      sublabel: 'some events from this machine were not recorded',
    };
  }
  return { color: 'bg-text-3', label: ev.eventType, sublabel: ev.model ?? undefined };
}

export function Timeline({
  events = [],
  session,
}: {
  events?: SessionEvent[];
  session: SessionDetail;
}) {
  const milestones = [
    {
      at: session.startedAt.toISOString(),
      description: session.repoName ? `Started in ${session.repoName}` : 'Session started',
      label: 'Session started',
    },
    session.endedAt
      ? {
          at: session.endedAt.toISOString(),
          description: session.endReason ? `End reason: ${session.endReason}` : 'Session ended',
          label: 'Session ended',
        }
      : null,
  ].filter(Boolean) as { at: string; description: string; label: string }[];

  const frictionScore = session.frictionScore;
  const frictionInfo = frictionScore !== null ? frictionBadge(frictionScore) : null;

  return (
    <div className="space-y-6">
      {/* Summary stats */}
      <Card className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Stat label="Duration" value={fmtDurationSec(session.durationSeconds)} />
        <Stat label="Tool calls" value={session.toolCallCount} />
        <Stat label="Tool errors" value={session.toolErrorCount} />
        <Stat label="User messages" value={session.userMessageCount} />
        <Stat label="Permission prompts" value={session.permissionPromptCount} />
        <Stat label="Denied tool calls" value={session.permissionDenyCount} />
        <Stat
          label="Context resets"
          value={
            session.compactionCount + session.clearCount > 0 ? (
              <span>
                {session.compactionCount} compact
                {session.clearCount > 0 && (
                  <span className="text-text-3"> · {session.clearCount} clear</span>
                )}
              </span>
            ) : (
              '—'
            )
          }
        />
        <Stat
          label="Continuity"
          value={
            session.isResume ? (
              <span className="text-warn">resumed</span>
            ) : (
              <span className="text-text-3">fresh start</span>
            )
          }
        />
        <Stat label="Model" value={session.primaryModel ?? '—'} />
        <Stat label="OS" value={session.os ?? '—'} />
        {session.prReviewDecision && (
          <Stat label="PR review" value={reviewDecisionLabel(session.prReviewDecision)} />
        )}
        <Stat
          label="Friction"
          value={
            frictionInfo ? (
              <span className={TONE_TEXT[frictionInfo.tone]}>
                {frictionInfo.label}{' '}
                <span className="text-text-3 text-xs">({fmtFriction(frictionScore ?? 0)})</span>
              </span>
            ) : (
              '—'
            )
          }
        />
        <Stat label="Shape" value={<ShapeBadge label={session.shapeLabel} />} />
      </Card>

      {/* Per-event timeline */}
      {events.length > 0 ? (
        <div className="space-y-3">
          <div className="relative">
            <div className="absolute left-2.5 top-0 bottom-0 w-px bg-border" />
            <div className="space-y-1">
              {events.map((ev, i) => {
                const { color, label, problem = false, sublabel } = describeEvent(ev);
                return (
                  <div key={i} className="flex gap-3 pl-8 relative items-start py-0.5">
                    <div
                      className={cx(
                        'absolute left-0 top-2 h-5 w-5 rounded-full border flex items-center justify-center',
                        problem ? 'bg-crit-soft border-crit-line' : 'bg-surface border-border',
                      )}
                    >
                      <div className={cx('h-2 w-2 rounded-full', color)} />
                    </div>
                    <div className="min-w-0">
                      <span
                        className={cx('text-sm font-mono', problem ? 'text-crit' : 'text-text-2')}
                      >
                        {label}
                      </span>
                      {sublabel && <span className="ml-2 text-xs text-text-3">{sublabel}</span>}
                      <span className="ml-2 text-xs text-text-3 font-mono">
                        {fmtTimeUtc(ev.ts)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
          <p className="text-xs text-text-3">
            {events.length >= SESSION_EVENTS_LIMIT
              ? `Showing the first ${SESSION_EVENTS_LIMIT.toLocaleString()} events — open the transcript for the full record. Times in UTC.`
              : 'Times in UTC.'}
          </p>
        </div>
      ) : (
        <div className="relative">
          <div className="absolute left-2.5 top-0 bottom-0 w-px bg-border" />
          <div className="space-y-4">
            {milestones.map((event, i) => (
              <div key={i} className="flex gap-4 pl-8 relative">
                <div className="absolute left-0 top-1.5 h-5 w-5 rounded-full bg-accent-soft border border-accent-line flex items-center justify-center">
                  <div className="h-2 w-2 rounded-full bg-accent" />
                </div>
                <div>
                  <p className="text-sm font-medium text-text">{event.label}</p>
                  <p className="text-xs text-text-3 font-mono">
                    {fmtDateTime(new Date(event.at))} UTC
                  </p>
                  <p className="text-xs text-text-2 mt-0.5">{event.description}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
