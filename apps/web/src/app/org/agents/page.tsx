import { CostAttributionNote } from '@/components/CostAttributionNote';
import { AgentComparisonTable } from '@/components/team-org/AgentComparisonTable';
import { AgentsTable } from '@/components/team-org/AgentsTable';
import { HiddenNote, HiddenOrgView } from '@/components/team-org/HiddenGroups';
import { PageHeader } from '@/components/team-org/PageHeader';
import { EmptyState, Stat } from '@/components/ui';
import { getAttributionCoverage, sumAttributed } from '@/lib/attribution-coverage';
import { fmtUsdOrDash } from '@/lib/fmt';
import {
  getAgentTypeComparison,
  getOrgSubagentStats,
  orgViewIsHidden,
  orgVisibleUserIds,
} from '@/lib/org-queries';
import { canViewIndividuals, requireOrgViewer } from '@/lib/roles';
import { daysAgo } from '@/lib/time';

export const metadata = { title: 'Agents · Org' };
export const dynamic = 'force-dynamic';

export default async function OrgAgentsPage({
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
    return <HiddenOrgView range={range} title="Agents" />;
  }
  const visibleIds = await orgVisibleUserIds(since);
  const [agents, agentComparison, coverage] = await Promise.all([
    getOrgSubagentStats(since, canView),
    getAgentTypeComparison(since, canView),
    getAttributionCoverage(visibleIds, since),
  ]);

  const totalSpawns = agents.reduce((s, a) => s + a.spawnCount, 0);
  const distinctTypes = agents.filter((a) => a.subagentType !== null).length;
  // Nullable on purpose: a window with no turn linkage has no attributed cost,
  // which is a different claim from $0.00 and must not be rendered as one.
  const attributed = sumAttributed(agents.map((a) => a.attributedCostUsd));
  const downstream = sumAttributed(agents.map((a) => a.downstreamCostUsd));

  return (
    <div className="space-y-8">
      <PageHeader
        breadcrumb="Org"
        description="The coding agents side by side, and the subagents they start"
        range={range}
        title="Agents"
      />

      <AgentComparisonTable rows={agentComparison} />
      <HiddenNote noun="agent" rows={agentComparison} />

      <h2 className="pt-2 text-sm font-semibold text-text-2">Subagent usage</h2>

      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <Stat label="Subagent starts" value={totalSpawns.toLocaleString()} />
        <Stat label="Agent types" value={distinctTypes.toString()} />
        {/* P14-004. Two lenses on the same dollars, never a total — hence two
            tiles with distinct labels rather than one "cost" figure. */}
        <Stat
          label="Turn-share cost"
          sub="Issuing turn's cost, split across its tool calls"
          value={fmtUsdOrDash(attributed)}
        />
        <Stat
          label="Downstream cost"
          sub="Input-side cost their output added to the next turn"
          value={fmtUsdOrDash(downstream)}
        />
      </div>

      <CostAttributionNote coverage={coverage} />

      <HiddenNote noun="subagent type" rows={agents} />
      {agents.length === 0 ? (
        agents.hidden ? null : (
          <EmptyState>No subagent activity recorded in the last {range} days.</EmptyState>
        )
      ) : (
        <AgentsTable agents={agents} totalSpawns={totalSpawns} />
      )}
    </div>
  );
}
