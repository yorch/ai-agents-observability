import { CostAttributionNote } from '@/components/CostAttributionNote';
import { PageHeader, teamPopulation } from '@/components/team-org/PageHeader';
import { Card, cx, EmptyState, SectionHeader, Stat, Table } from '@/components/ui';
import { getAttributionCoverage } from '@/lib/attribution-coverage';
import { fmtDurationOrDash, fmtUsdOrDash, fmtUsdSession } from '@/lib/fmt';
import { teamTitle } from '@/lib/page-title';
import { requireTeamLead } from '@/lib/roles';
import { pageParams } from '@/lib/route-params';
import {
  getTeamSkillUsage,
  getTeamToolCategoryBreakdown,
  getTeamToolStats,
  getTeamUniqueToolCount,
  resolveTeamVisibility,
} from '@/lib/team-queries';
import { daysAgo } from '@/lib/time';
import { toolCategoryLabel } from '@/lib/tool-category-labels';

export function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  return teamTitle(params, 'Tools');
}

export const dynamic = 'force-dynamic';

export default async function TeamToolsPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ range?: string }>;
}) {
  const { slug } = await pageParams(params);
  const { range: rangeParam } = await searchParams;
  const range = ([7, 30, 90].includes(Number(rangeParam)) ? Number(rangeParam) : 30) as 7 | 30 | 90;

  const { teamId, teamName } = await requireTeamLead(slug);
  const since = daysAgo(range);

  const { totalCount, visibleIds } = await resolveTeamVisibility(teamId);
  const [tools, categories, uniqueTools, skills, coverage] = await Promise.all([
    getTeamToolStats(visibleIds, since),
    getTeamToolCategoryBreakdown(visibleIds, since),
    getTeamUniqueToolCount(visibleIds, since),
    getTeamSkillUsage(visibleIds, since),
    getAttributionCoverage(visibleIds, since),
  ]);

  // Window-wide totals come from the category breakdown (the full population);
  // `tools` is only the top-20 page and would understate every headline number.
  const totalCalls = categories.reduce((s, r) => s + r.callCount, 0);
  const totalDenied = categories.reduce((s, r) => s + r.denyCount, 0);
  const denyRate = totalCalls > 0 ? totalDenied / totalCalls : 0;

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb={teamName}
        description="What agents do for the team: the tools and skills they call"
        population={teamPopulation(visibleIds.length, totalCount)}
        range={range}
        title="Tools"
      />

      <div className="grid gap-4 sm:grid-cols-3">
        <Stat label="Tool calls" value={totalCalls.toLocaleString()} sub="in this period" />
        <Stat
          label="Unique tools"
          value={uniqueTools.toLocaleString()}
          sub="called at least once"
        />
        <Stat
          label="Denial rate"
          value={`${(denyRate * 100).toFixed(1)}%`}
          sub="tool calls that were refused"
        />
      </div>

      {categories.length > 0 && (
        <Card>
          <SectionHeader>By category</SectionHeader>
          <div className="flex flex-wrap gap-2">
            {categories.map((c) => (
              <div
                key={c.category}
                className="flex items-center gap-2 rounded bg-surface-2 px-3 py-1.5 text-sm"
              >
                <span className="text-text">{toolCategoryLabel(c.category)}</span>
                <span className="font-mono text-xs text-text-2">
                  {c.callCount.toLocaleString()}
                </span>
              </div>
            ))}
          </div>
        </Card>
      )}

      {tools.length > 0 ? (
        <Card title="Top tools" caption="The 20 most used.">
          <Table
            columns={[
              { label: 'Tool' },
              { align: 'right', label: 'Tool calls', mono: true },
              { align: 'right', label: 'Denied', mono: true },
              { align: 'right', label: 'Deny %', mono: true },
              { align: 'right', label: 'Avg duration', mono: true },
              { align: 'right', label: 'Developers', mono: true },
              // P14-004: two lenses on the same dollars, never a total.
              { align: 'right', label: 'Turn share', mono: true },
              { align: 'right', label: 'Downstream', mono: true },
            ]}
          >
            {tools.map((r) => (
              <tr key={r.toolName} className="border-b border-border-subtle">
                <td className="py-2 font-mono text-text">{r.toolName}</td>
                <td className="py-2 text-right font-mono text-text-2">
                  {r.callCount.toLocaleString()}
                </td>
                <td
                  className={cx(
                    'py-2 text-right font-mono',
                    r.denyCount > 0 ? 'text-warn' : 'text-text-3',
                  )}
                >
                  {r.denyCount > 0 ? r.denyCount : '—'}
                </td>
                <td className="py-2 text-right font-mono text-text-2">
                  {r.denyRate > 0 ? `${(r.denyRate * 100).toFixed(1)}%` : '—'}
                </td>
                <td className="py-2 text-right font-mono text-text-2">
                  {fmtDurationOrDash(r.avgDurationMs)}
                </td>
                <td className="py-2 text-right font-mono text-text-2">{r.distinctUsers}</td>
                <td className="py-2 text-right font-mono text-text-2">
                  {fmtUsdOrDash(r.attributedCostUsd)}
                </td>
                <td className="py-2 text-right font-mono text-text-2">
                  {fmtUsdOrDash(r.downstreamCostUsd)}
                </td>
              </tr>
            ))}
          </Table>
          <CostAttributionNote className="mt-3" coverage={coverage} />
        </Card>
      ) : (
        <EmptyState>No tool activity in this period</EmptyState>
      )}

      {skills.length > 0 && (
        <Card>
          <SectionHeader>Skills &amp; slash commands</SectionHeader>
          <Table
            columns={[
              { label: 'Name' },
              { label: 'Type' },
              { align: 'right', label: 'Invocations', mono: true },
              { align: 'right', label: 'Developers', mono: true },
              // The pre-P14-004 session proxy, kept beside the real numbers.
              { align: 'right', label: 'Avg session $', mono: true },
              { align: 'right', label: 'Turn share', mono: true },
              { align: 'right', label: 'Downstream', mono: true },
            ]}
          >
            {skills.map((r) => (
              <tr key={`${r.kind}:${r.name}`} className="border-b border-border-subtle">
                <td className="py-2 font-mono text-text">/{r.name}</td>
                <td className="py-2 text-xs capitalize text-text-3">{r.kind}</td>
                <td className="py-2 text-right font-mono text-text-2">{r.callCount}</td>
                <td className="py-2 text-right font-mono text-text-2">{r.distinctUsers}</td>
                <td className="py-2 text-right font-mono text-text-2">
                  {r.avgSessionCostUsd !== null ? fmtUsdSession(r.avgSessionCostUsd) : '—'}
                </td>
                <td className="py-2 text-right font-mono text-text-2">
                  {fmtUsdOrDash(r.attributedCostUsd)}
                </td>
                <td className="py-2 text-right font-mono text-text-2">
                  {fmtUsdOrDash(r.downstreamCostUsd)}
                </td>
              </tr>
            ))}
          </Table>
          <CostAttributionNote className="mt-3" coverage={coverage} />
        </Card>
      )}
    </div>
  );
}
