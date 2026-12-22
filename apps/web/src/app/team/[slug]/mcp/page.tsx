import { CostAttributionNote } from '@/components/CostAttributionNote';
import { McpServerCard, mcpErrorRate } from '@/components/team-org/McpServerCard';
import { PageHeader, teamPopulation } from '@/components/team-org/PageHeader';
import { SubjectQualityPanel } from '@/components/team-org/SubjectQualityPanel';
import { EmptyState, Stat } from '@/components/ui';
import { addNullable, getAttributionCoverage, sumAttributed } from '@/lib/attribution-coverage';
import { fmtUsdOrDash } from '@/lib/fmt';
import { teamTitle } from '@/lib/page-title';
import { requireTeamLead } from '@/lib/roles';
import { pageParams } from '@/lib/route-params';
import { shownRows } from '@/lib/small-groups';
import { getMcpQuality, getSubjectScoreSeries } from '@/lib/subject-quality-queries';
import type { McpTeamDetailRow } from '@/lib/team-queries';
import { getTeamMcpDetails, resolveTeamVisibility } from '@/lib/team-queries';
import { daysAgo } from '@/lib/time';

export function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  return teamTitle(params, 'MCP');
}

export const dynamic = 'force-dynamic';

export default async function TeamMcpPage({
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
  const [details, quality, coverage] = await Promise.all([
    getTeamMcpDetails(visibleIds, since),
    getMcpQuality(visibleIds, since),
    getAttributionCoverage(visibleIds, since),
  ]);

  type ServerEntry = {
    // Nullable, and separately: two lenses on the same dollars (P14-004),
    // never a total.
    attributedCostUsd: number | null;
    distinctUsers: number;
    downstreamCostUsd: number | null;
    durationCount: number;
    durationSum: number;
    p95DurationMs: number | null;
    tools: McpTeamDetailRow[];
    totalCalls: number;
    totalDenies: number;
    totalErrors: number;
    totalKnown: number;
  };

  const serverMap = new Map<string, ServerEntry>();
  for (const row of details) {
    if (!serverMap.has(row.mcpServer)) {
      serverMap.set(row.mcpServer, {
        attributedCostUsd: null,
        distinctUsers: row.serverDistinctUsers,
        downstreamCostUsd: null,
        durationCount: 0,
        durationSum: 0,
        p95DurationMs: null,
        tools: [],
        totalCalls: 0,
        totalDenies: 0,
        totalErrors: 0,
        totalKnown: 0,
      });
    }
    const entry = serverMap.get(row.mcpServer) as ServerEntry;
    entry.tools.push(row);
    entry.totalCalls += row.callCount;
    entry.totalDenies += row.denyCount;
    entry.totalErrors += row.errorCount;
    entry.totalKnown += row.knownCount;
    // `null + x` would be 0 + x, which would turn "not attributed" into $0.00
    // the moment one tool on the server had a number and another did not.
    entry.attributedCostUsd = addNullable(entry.attributedCostUsd, row.attributedCostUsd);
    entry.downstreamCostUsd = addNullable(entry.downstreamCostUsd, row.downstreamCostUsd);
    if (row.avgDurationMs !== null) {
      entry.durationSum += row.avgDurationMs * row.callCount;
      entry.durationCount += row.callCount;
    }
    if (row.p95DurationMs !== null) {
      entry.p95DurationMs =
        entry.p95DurationMs === null
          ? row.p95DurationMs
          : Math.max(entry.p95DurationMs, row.p95DurationMs);
    }
  }

  const servers = [...serverMap.entries()].sort(([, a], [, b]) => b.totalCalls - a.totalCalls);

  const totalCalls = servers.reduce((s, [, v]) => s + v.totalCalls, 0);
  const overallErrorRate = mcpErrorRate({
    totalDenies: servers.reduce((s, [, v]) => s + v.totalDenies, 0),
    totalErrors: servers.reduce((s, [, v]) => s + v.totalErrors, 0),
    totalKnown: servers.reduce((s, [, v]) => s + v.totalKnown, 0),
  });

  // The stored series behind the error-rate column (P13-013). Keyed the same
  // way `scores.subject_id` is, so the panel needs no id-shaping of its own.
  const qualitySeries = await getSubjectScoreSeries('MCP_SERVER', shownRows(quality));

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb={teamName}
        description="The MCP servers agents call: health, speed and cost"
        population={teamPopulation(visibleIds.length, totalCount)}
        range={range}
        title="MCP"
      />

      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <Stat label="MCP calls" value={totalCalls.toLocaleString()} sub="in this period" />
        <Stat
          label="Active servers"
          value={servers.length.toString()}
          sub="with at least one call"
        />
        <Stat
          label="Failed or denied"
          sub="of calls with a known result"
          value={
            overallErrorRate !== null
              ? `${(overallErrorRate * 100).toFixed(1)}%`
              : totalCalls > 0
                ? 'not reported'
                : '—'
          }
          accent={overallErrorRate !== null && overallErrorRate > 0.05 ? 'warn' : undefined}
        />
        {/* P14-004. Two lenses on the same dollars — the tile shows the
            issuing-turn share, and the caption below names the other. */}
        <Stat
          label="Turn-share cost"
          sub="the calls' part of their turns' cost"
          value={fmtUsdOrDash(sumAttributed(details.map((d) => d.attributedCostUsd)))}
        />
      </div>

      <CostAttributionNote coverage={coverage} />

      <SubjectQualityPanel
        caption={`How sessions that used each server compare with matched sessions that did not, over the last ${range} days.`}
        rows={quality}
        series={qualitySeries}
        subjectNoun="MCP server"
        title="Effectiveness"
      />

      {servers.length === 0 ? (
        <EmptyState>No MCP usage recorded in the last {range} days.</EmptyState>
      ) : (
        <div className="space-y-4">
          {servers.map(([server, data]) => {
            const errorRate = mcpErrorRate(data);
            const avgDurationMs =
              data.durationCount > 0 ? Math.round(data.durationSum / data.durationCount) : null;
            return (
              <McpServerCard
                key={server}
                avgDurationMs={avgDurationMs}
                data={data}
                errorRate={errorRate}
                server={server}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
