import { CostAttributionNote } from '@/components/CostAttributionNote';
import { HeldRows, HeldStat, HiddenNote, HiddenOrgView } from '@/components/team-org/HiddenGroups';
import { McpServerCard, mcpErrorRate } from '@/components/team-org/McpServerCard';
import { PageHeader } from '@/components/team-org/PageHeader';
import { SubjectQualityPanel } from '@/components/team-org/SubjectQualityPanel';
import { Card, Cell, EmptyState, Row, Table } from '@/components/ui';
import { addNullable, getAttributionCoverage, sumAttributed } from '@/lib/attribution-coverage';
import { fmtDurationOrDash, fmtUsdOrDash } from '@/lib/fmt';
import {
  getMcpServerDetails,
  type McpServerDetailRow,
  orgViewIsHidden,
  orgVisibleUserIds,
} from '@/lib/org-queries';
import { canViewIndividuals, requireOrgViewer } from '@/lib/roles';
import { shownRows } from '@/lib/small-groups';
import {
  getMcpFailureSplit,
  getMcpQuality,
  getSubjectScoreSeries,
} from '@/lib/subject-quality-queries';
import { daysAgo } from '@/lib/time';

export const metadata = { title: 'MCP · Org' };
export const dynamic = 'force-dynamic';

export default async function OrgMcpPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string }>;
}) {
  const { orgRole } = await requireOrgViewer();

  const { range: rangeParam } = await searchParams;
  const range = ([7, 30, 90].includes(Number(rangeParam)) ? Number(rangeParam) : 30) as 7 | 30 | 90;
  const since = daysAgo(range);
  const canView = canViewIndividuals(orgRole);
  if (await orgViewIsHidden(since, canView)) {
    return <HiddenOrgView range={range} title="MCP" />;
  }
  const visibleIds = await orgVisibleUserIds(since);
  const [details, quality, failureSplit, coverage] = await Promise.all([
    getMcpServerDetails(since, canView),
    getMcpQuality(visibleIds, since, undefined, canView),
    getMcpFailureSplit(visibleIds, since, canView),
    getAttributionCoverage(visibleIds, since),
  ]);

  // Group rows by server, computing server-level aggregates
  type ServerEntry = {
    // Nullable, and separately: two lenses on the same dollars (P14-004),
    // never a total.
    attributedCostUsd: number | null;
    distinctUsers: number;
    downstreamCostUsd: number | null;
    durationCount: number;
    durationSum: number;
    p95DurationMs: number | null;
    tools: McpServerDetailRow[];
    totalCalls: number;
    totalDenies: number;
    totalErrors: number;
    totalKnown: number;
  };

  const serverMap = new Map<string, ServerEntry>();
  for (const row of shownRows(details)) {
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
        breadcrumb="Org"
        description="The MCP servers agents call: health, speed and cost"
        range={range}
        title="MCP"
      />

      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <HeldStat
          label="MCP calls"
          noun="tool"
          rows={details}
          sub="in this period"
          value={() => totalCalls.toLocaleString()}
        />
        <HeldStat
          label="Active servers"
          noun="tool"
          rows={details}
          value={() => servers.length.toString()}
          sub="with at least one call"
        />
        <HeldStat
          label="Failed or denied"
          noun="tool"
          rows={details}
          sub="of calls with a known result"
          value={() =>
            overallErrorRate !== null
              ? `${(overallErrorRate * 100).toFixed(1)}%`
              : totalCalls > 0
                ? 'not reported'
                : '—'
          }
          accent={() => (overallErrorRate !== null && overallErrorRate > 0.05 ? 'warn' : undefined)}
        />
        {/* P14-004. Two lenses on the same dollars — the tile shows the
            issuing-turn share, and the caption below names the other. */}
        <HeldStat
          label="Turn-share cost"
          noun="tool"
          rows={details}
          sub="the calls' part of their turns' cost"
          value={(shown) => fmtUsdOrDash(sumAttributed(shown.map((d) => d.attributedCostUsd)))}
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

      {(shownRows(failureSplit).length > 0 || failureSplit.hidden) && (
        <Card
          caption="A non-zero exit that returned no payload at all did not reach a tool — that is the server. One that returned a payload is the tool's own error. The two need different owners, so they are never summed into one rate."
          flush
          title="Failure attribution"
        >
          <div className="px-4 pb-4">
            <HeldRows empty={null} noun="server" rows={failureSplit}>
              {(shown) => (
                <Table
                  columns={[
                    { label: 'Server' },
                    { align: 'right', label: 'Calls', mono: true },
                    { align: 'right', label: 'Server unavailable', mono: true },
                    { align: 'right', label: 'Tool returned error', mono: true },
                    { align: 'right', label: 'p95 duration', mono: true },
                  ]}
                >
                  {shown.map((r) => (
                    <Row key={r.mcpServer}>
                      <Cell>
                        <span className="font-mono text-text">{r.mcpServer}</span>
                      </Cell>
                      <Cell num className="text-text-2">
                        {r.calls.toLocaleString()}
                      </Cell>
                      <Cell num className="text-text-2">
                        {r.knownCalls > 0 ? r.unavailable.toLocaleString() : 'not reported'}
                      </Cell>
                      <Cell num className="text-text-2">
                        {r.knownCalls > 0 ? r.toolErrors.toLocaleString() : 'not reported'}
                      </Cell>
                      <Cell num className="text-text-2">
                        {fmtDurationOrDash(r.p95DurationMs)}
                      </Cell>
                    </Row>
                  ))}
                </Table>
              )}
            </HeldRows>
          </div>
        </Card>
      )}

      <HiddenNote noun="tool" rows={details} />
      {servers.length === 0 ? (
        details.hidden ? null : (
          <EmptyState>No MCP usage recorded in the last {range} days.</EmptyState>
        )
      ) : (
        <div className="space-y-4">
          {servers.map(([server, data]) => {
            const errorRate = mcpErrorRate(data);
            const avgDurationMs =
              data.durationCount > 0 ? Math.round(data.durationSum / data.durationCount) : null;
            return (
              <McpServerCard
                key={server}
                anyToolHidden={details.hidden?.names.some((n) => n.startsWith(`${server}/`))}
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
