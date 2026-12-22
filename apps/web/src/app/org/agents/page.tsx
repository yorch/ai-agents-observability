import { CostAttributionNote } from '@/components/CostAttributionNote';
import { AgentComparisonTable } from '@/components/team-org/AgentComparisonTable';
import { AgentsTable } from '@/components/team-org/AgentsTable';
import { HeldStat, HiddenOrgView } from '@/components/team-org/HiddenGroups';
import { PageHeader } from '@/components/team-org/PageHeader';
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

  return (
    <div className="space-y-8">
      <PageHeader
        breadcrumb="Org"
        description="The coding agents side by side, and the subagents they start"
        range={range}
        title="Agents"
      />

      <AgentComparisonTable rows={agentComparison} />

      <h2 className="pt-2 text-sm font-semibold text-text-2">Subagent usage</h2>

      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <HeldStat
          label="Subagent starts"
          noun="type"
          rows={agents}
          value={(shown) => shown.reduce((s, a) => s + a.spawnCount, 0).toLocaleString()}
        />
        <HeldStat
          label="Agent types"
          noun="type"
          rows={agents}
          value={(shown) => shown.filter((a) => a.subagentType !== null).length.toString()}
        />
        {/* P14-004. Two lenses on the same dollars, never a total — hence two
            tiles with distinct labels rather than one "cost" figure. A period with
            no turn linkage has no such cost, and shows a dash rather than $0.00. */}
        <HeldStat
          noun="type"
          rows={agents}
          label="Turn-share cost"
          sub="Issuing turn's cost, split across its tool calls"
          value={(shown) => fmtUsdOrDash(sumAttributed(shown.map((a) => a.attributedCostUsd)))}
        />
        <HeldStat
          noun="type"
          rows={agents}
          label="Downstream cost"
          sub="Input-side cost their output added to the next turn"
          value={(shown) => fmtUsdOrDash(sumAttributed(shown.map((a) => a.downstreamCostUsd)))}
        />
      </div>

      <CostAttributionNote coverage={coverage} />

      <AgentsTable agents={agents} />
    </div>
  );
}
