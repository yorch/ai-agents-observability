import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { OversightPanel } from '../src/components/me/OversightPanel';
import { ShapeDistributionChart } from '../src/components/me/ShapeDistributionChart';
import { ReportDigest } from '../src/components/reports/ReportDigest';
import { ActivityCalendar } from '../src/components/team-org/ActivityCalendar';
import { AgentsTable } from '../src/components/team-org/AgentsTable';
import { HeldRows, HeldStat } from '../src/components/team-org/HiddenGroups';
import { ScopedTrendCharts } from '../src/components/team-org/ScopedTrendCharts';
import { SpendForecast } from '../src/components/team-org/SpendForecast';
import {
  DeprecationCandidates,
  SubjectQualityPanel,
} from '../src/components/team-org/SubjectQualityPanel';
import type { SubagentStatRow } from '../src/lib/org-queries';
import type { OversightSummary } from '../src/lib/oversight-queries';
import type { RegisteredProjection } from '../src/lib/projections';
import type { ReportDigest as Digest } from '../src/lib/reporting';
import { dayFilterLabel, dayInputValue } from '../src/lib/reporting-range';
import { type HiddenGroups, held } from '../src/lib/small-groups';
import type { DeprecationCandidate, SubjectQualityRow } from '../src/lib/subject-quality-queries';
import type { ActivityHeatmapCell, ScopedTrendPoint } from '../src/lib/trend-queries';

// A figure withheld for privacy must never read as zero, "none", "not reported" or a total.

const html = (node: React.ReactNode) => renderToStaticMarkup(node);
const text = (node: React.ReactNode) => html(node).replace(/<[^>]+>/g, ' ');
const hidden = (...names: string[]): HiddenGroups => ({ count: names.length, names });
const rows = [{ n: 2 }, { n: 5 }];
const sum = (shown: { n: number }[]) => String(shown.reduce((s, r) => s + r.n, 0));

describe('HeldRows', () => {
  const list = (r: ReturnType<typeof held<{ n: number }>>) =>
    text(
      <HeldRows empty="No tools in this period." noun="tool" rows={r}>
        {(shown) => `sum ${sum(shown)}`}
      </HeldRows>,
    );

  it('only says "none" when nothing was hidden', () => {
    expect(list(held([]))).toBe('No tools in this period.');
    expect(list(held([], hidden('Bash')))).not.toContain('No tools');
    expect(list(held([], hidden('Bash')))).toContain('Hidden to protect individuals');
  });

  it('puts the note next to the rows that are shown', () => {
    expect(list(held([...rows]))).toBe('sum 7');
    expect(list(held([...rows], hidden('Bash')))).toMatch(/Hidden to protect.*Bash.*sum 7/);
  });
});

describe('HeldStat', () => {
  const stat = (r: ReturnType<typeof held<{ n: number }>>) =>
    text(<HeldStat label="Calls" noun="category" rows={r} sub="in this period" value={sum} />);

  it('is a total, a labelled part of it, or hidden, and never zero for hidden', () => {
    expect(stat(held([]))).toContain(' 0 ');
    expect(stat(held([...rows]))).toMatch(/7\s+in this period\s*$/);
    expect(stat(held([...rows], hidden('exec')))).toContain(
      'in this period, without hidden categories',
    );
    expect(stat(held([], hidden('exec')))).toContain('Hidden');
    expect(stat(held([], hidden('exec')))).not.toContain(' 0 ');
  });
});

describe('panels with hidden rows', () => {
  const oversight = (over: Partial<OversightSummary>): OversightSummary => ({
    avgResponseMs: 0,
    denyRate: 0,
    interruptCount: 0,
    lowOversightShare: 0,
    modeMix: held<{ count: number; mode: string }>([]),
    notificationCount: 0,
    permissionDenyCount: 0,
    permissionPromptCount: 0,
    responseSampleCount: 0,
    rubberStamp: false,
    toolCallCount: 0,
    totalSessions: 38,
    ...over,
  });

  it('does not call sessions with a hidden mode "not reported"', () => {
    const panel = text(
      <OversightPanel
        data={oversight({
          lowOversightShare: null,
          modeMix: held<{ count: number; mode: string }>([], hidden('plan', 'bypass')),
        })}
        scope="org"
      />,
    );
    expect(panel).toContain('hidden or not reported (38)');
    expect(panel).toContain('Hidden to protect individuals (fewer than 3 developers)');
    expect(panel).toContain('is hidden to protect individuals');
    expect(panel).not.toMatch(/0% of 38/);
  });

  it('does not call a hidden comparison side too small, or empty', () => {
    const row = {
      distinctUsers: 5,
      downstreamCalls: 0,
      downstreamErrors: 0,
      downstreamKnown: 0,
      invocations: 9,
      kind: 'skill',
      name: 'review',
      with: { ciFailed: 0, medianFriction: 0.2, mergedPrs: 0, reverted: 0, sessionCount: 40 },
      without: null,
    } as unknown as SubjectQualityRow;
    const panel = (r: Parameters<typeof SubjectQualityPanel>[0]['rows']) =>
      text(<SubjectQualityPanel caption="c" rows={r} subjectNoun="Skill" title="Effectiveness" />);
    expect(panel(held([row]))).toContain('0.20 / hidden');
    expect(panel(held([row]))).not.toContain('too few sessions');
    expect(panel(held<SubjectQualityRow>([], hidden('review')))).not.toContain('No Skill');
    expect(panel(held<SubjectQualityRow>([]))).toContain('No Skill');
  });

  it('does not say there is nothing to retire when that was hidden', () => {
    const none = text(
      <DeprecationCandidates
        candidates={held<DeprecationCandidate>([], hidden('old'))}
        windowDays={30}
      />,
    );
    expect(none).toContain('old');
    expect(none).not.toContain('No deprecation candidates');
  });

  it('gives no shares of a list that is not complete', () => {
    const agents = [
      {
        attributedCostUsd: null,
        avgDurationMs: null,
        distinctUsers: 4,
        downstreamCostUsd: null,
        spawnCount: 3,
        subagentType: 'explore',
      },
    ] as unknown as SubagentStatRow[];
    expect(text(<AgentsTable agents={held([...agents])} />)).toContain('100.0%');
    expect(text(<AgentsTable agents={held([...agents], hidden('plan'))} />)).not.toContain('%');

    const shapes = (h?: HiddenGroups) =>
      text(<ShapeDistributionChart histogram={{ planning: 3 }} shapes={held(['planning'], h)} />);
    expect(shapes()).toContain('100%');
    expect(shapes(hidden('minimal'))).not.toContain('%');
  });

  it('shows the forecast without a claim this reader may not see', () => {
    const claim = { projectedHigh: 300, projectedLow: 200 } as unknown as RegisteredProjection;
    const card = text(
      <SpendForecast
        budgetClaim={null}
        dailyRunRate={10}
        monthClaim={null}
        rolling30dClaim={claim}
        teamClaims={[]}
      />,
    );
    expect(card).toContain('$200.00 – $300.00');
    expect(card).toMatch(/This month \(projected\)\s+Hidden/);
  });
});

describe('hidden days', () => {
  const day = (iso: string, sessionCount: number): ScopedTrendPoint => ({
    costUsd: 1,
    day: new Date(`${iso}T00:00:00Z`),
    models: [],
    sessionCount,
  });
  const period = {
    end: new Date('2026-12-04T12:00:00Z'),
    start: new Date('2026-12-02T00:00:00Z'),
  };

  it('are not "0 sessions" in the calendar', () => {
    const tips = [
      ...html(
        <ActivityCalendar
          period={period}
          points={held([day('2026-12-02', 4)], hidden('2026-12-03'))}
        />,
      ).matchAll(/data-tip="([^"]+)"/g),
    ].map((m) => m[1]);
    expect(tips.find((t) => t?.includes('Dec 2,'))).toContain('4 sessions');
    expect(tips.find((t) => t?.includes('Dec 3,'))).toContain('Hidden');
    expect(tips.find((t) => t?.includes('Dec 4,'))).toContain('0 sessions');
  });

  it('say why in the calendar: too few people, or to protect another day', () => {
    const hiddenDays = { ...hidden('2026-12-02', '2026-12-03'), others: hidden('2026-12-03') };
    const map = html(<ActivityCalendar period={period} points={held([], hiddenDays)} />);
    expect(map).toContain('Dec 2, 2026|Hidden: fewer than 3 developers');
    expect(map).toContain('Dec 3, 2026|Hidden: to protect another day');
  });

  it('come without the hourly map for a reader who does not get it', () => {
    const charts = (heatmap: ActivityHeatmapCell[] | null) =>
      text(<ScopedTrendCharts heatmap={heatmap} period={period} points={held([])} />);
    expect(charts(null)).not.toContain('Activity by hour');
    expect(charts([])).toContain('No hourly activity in this period.');
  });

  it('are named under the charts and the weekly totals', () => {
    const charts = text(
      <ScopedTrendCharts
        period={period}
        points={held([day('2026-11-23', 4)], hidden('2026-11-24'))}
      />,
    );
    expect(charts).toContain('Hidden days are not counted');
    expect(charts).toContain('at least two shown days');
  });
});

describe('the report', () => {
  const digest = (over: Partial<Digest>): Digest => ({
    generatedAt: '',
    metrics: [{ current: 5, label: 'Sessions', prior: 2, unit: 'count' }],
    notes: [],
    period: { days: 30, end: '', start: '' },
    scope: { label: 'Organization', type: 'org' },
    topModels: [],
    topTools: [],
    ...over,
  });
  const page = (over: Partial<Digest>) =>
    text(
      <ReportDigest
        apiHref="/x?range=30"
        report={digest(over)}
        trendPeriod={{ end: new Date(), start: new Date() }}
      />,
    );

  it('does not call hidden models and tools unused', () => {
    expect(page({})).toContain('No model cost is recorded');
    const all = page({ hidden: { models: hidden('m1'), tools: hidden('Bash') } });
    expect(all).not.toMatch(/No model|No tool/);
    expect(all).toMatch(/m1[\s\S]*Bash/);
    expect(
      page({
        hidden: { models: hidden('m1') },
        topModels: [{ costUsd: 3, model: 'm2', sessions: 4 }],
      }),
    ).toContain('of the cost of the models shown');
  });
});

describe('the dates of a report link', () => {
  it('fit a date input and read as a time in the chip', () => {
    expect(dayInputValue(new Date('2026-12-02T10:11:12.345Z'))).toBe('2026-12-02');
    expect(dayInputValue(undefined)).toBe('');
    expect(dayFilterLabel('2026-12-02')).toBe('2026-12-02');
    expect(dayFilterLabel('2026-12-02T10:11:12.345Z')).toBe('Dec 2, 2026, 10:11 UTC');
  });
});
