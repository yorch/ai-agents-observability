import { HiddenNote } from '@/components/team-org/HiddenGroups';
import { Card, SectionHeader, ShareBar, Stat } from '@/components/ui';
import { fmtDurationOrDash, fmtPct } from '@/lib/fmt';
import type { OversightSummary } from '@/lib/oversight-queries';
import { shownRows } from '@/lib/small-groups';

// Oversight & Autonomy panel (R4) + over-trust callout (R5). Pure presentational
// server component: renders the autonomy-mode mix, approval friction, and human
// response latency captured in R1–R3.

// Autonomy modes are a categorical set, not a severity scale — they take the
// chart series palette in fixed order so a mode keeps its colour whatever the
// mix. Risk is conveyed by the over-trust callout below, not by hue.
const MODE_COLOR: Record<string, string> = {
  accept_edits: 'bg-series-2',
  auto: 'bg-series-5',
  bypass: 'bg-series-6',
  dont_ask: 'bg-series-4',
  normal: 'bg-series-1',
  plan: 'bg-series-3',
};

const MODE_LABEL: Record<string, string> = {
  accept_edits: 'accept edits',
  auto: 'auto',
  bypass: 'bypass',
  dont_ask: "don't ask",
  normal: 'default',
  plan: 'plan',
  unreported: 'not reported',
};

export function OversightPanel({
  data,
  scope = 'me',
}: {
  data: OversightSummary;
  /** Whose activity this summarises; drives the copy ("by you" is wrong on a team or org page). */
  scope?: 'me' | 'team' | 'org';
}) {
  if (data.totalSessions === 0) {
    return null;
  }

  // Agents without permission modes report none. Left out, they are a blank
  // stretch of bar and counts that do not add up to the total.
  // Modes hidden to protect individuals are in that stretch too, and cannot be told apart.
  const shown = shownRows(data.modeMix);
  const reported = shown.reduce((sum, m) => sum + m.count, 0);
  const labelOf = (mode: string) =>
    mode === 'unreported' && data.modeMix.hidden
      ? 'hidden or not reported'
      : (MODE_LABEL[mode] ?? mode);
  const mix = [
    ...shown,
    ...(reported < data.totalSessions
      ? [{ count: data.totalSessions - reported, mode: 'unreported' }]
      : []),
  ];

  return (
    <div className="space-y-3">
      {scope === 'me' && <SectionHeader>Oversight and autonomy</SectionHeader>}

      {data.rubberStamp && (
        <div className="rounded-lg border border-crit-line bg-crit-soft p-3 text-sm text-crit">
          <span className="font-semibold">Prompts may be approved unread.</span> Most sessions ran
          without a check before each action, almost nothing was denied, and prompts were answered
          very fast.{' '}
          {scope === 'me'
            ? 'Worth a second look at a recent autonomous session before trusting the next one.'
            : 'Worth a second look at a recent autonomous session in this scope.'}
        </div>
      )}

      {/* Autonomy mode mix */}
      <Card
        title="Autonomy mix"
        caption={`How much the agent could do without asking. ${data.lowOversightShare === null ? 'The share of sessions that' : `${fmtPct(data.lowOversightShare)} of ${data.totalSessions.toLocaleString()} ${data.totalSessions === 1 ? 'session' : 'sessions'}`} ran without a check before each action${data.lowOversightShare === null ? ' is hidden to protect individuals' : ''}.`}
      >
        <div>
          <ShareBar
            total={data.totalSessions}
            segments={mix.map((m) => ({
              className: MODE_COLOR[m.mode] ?? 'bg-series-none',
              key: m.mode,
              label: `${labelOf(m.mode)}: ${m.count}`,
              value: m.count,
            }))}
          />
        </div>
        <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1">
          {mix.map((m) => (
            <span key={m.mode} className="flex items-center gap-1.5 text-xs text-text-2">
              <span className={`h-2 w-2 rounded-full ${MODE_COLOR[m.mode] ?? 'bg-series-none'}`} />
              {labelOf(m.mode)} ({m.count})
            </span>
          ))}
        </div>
        <HiddenNote noun="mode" rows={data.modeMix} />
      </Card>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat
          label="Denial rate"
          value={fmtPct(data.denyRate, 1)}
          sub={`${data.permissionDenyCount.toLocaleString()} of ${data.toolCallCount.toLocaleString()} tool calls refused`}
        />
        <Stat
          label="Time to answer"
          value={fmtDurationOrDash(data.avgResponseMs)}
          sub={`average over ${data.responseSampleCount.toLocaleString()} permission ${data.responseSampleCount === 1 ? 'prompt' : 'prompts'}`}
        />
        <Stat
          label="Permission prompts"
          value={data.permissionPromptCount.toLocaleString()}
          sub="times an agent asked first"
        />
        <Stat
          label="Interrupts"
          value={data.interruptCount.toLocaleString()}
          sub={`times ${scope === 'me' ? 'you' : scope === 'team' ? 'a member' : 'a developer'} stopped an agent`}
        />
      </div>
      <p className="text-xs text-text-2">
        What to look for: many denials of the same tool mean its permission rule or the instructions
        need work. Almost none, with answers in a second or two, can mean prompts are approved
        unread.
      </p>
    </div>
  );
}
