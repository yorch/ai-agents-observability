import { getGovernanceAccessCounts } from '@ai-agents-observability/queries/page-queries/org';
import { CheckIcon } from '@/components/icons';
import { OversightPanel } from '@/components/me/OversightPanel';
import { PageHeader } from '@/components/team-org/PageHeader';
import { Cell, EmptyState, Row, Stat, Table } from '@/components/ui';
import { orgViewIsHidden } from '@/lib/org-queries';
import { getOrgOversight } from '@/lib/oversight-queries';
import { getAgentPrProvenance } from '@/lib/pr-provenance-queries';
import { VIEW_HIDDEN } from '@/lib/small-groups';
import '@/lib/queries-config';
import { canViewIndividuals, requireOrgViewer } from '@/lib/roles';
import { daysAgo } from '@/lib/time';

export const metadata = { title: 'Governance · Org' };

export const dynamic = 'force-dynamic';

/**
 * Governance & oversight-posture report (R12). Aggregate, visibility-scoped
 * evidence of how much autonomy the org grants its coding agents and how
 * privileged access is governed — the kind of record EU AI Act Art. 14 / NIST
 * RMF / SOC 2 human-oversight expectations ask for. PR authors are named only to
 * readers who may see individuals.
 */
export default async function GovernancePage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string }>;
}) {
  const { orgRole } = await requireOrgViewer();
  const { range: rangeParam } = await searchParams;
  // Shared ?range convention + DateRangePicker, consistent with team/org dashboards.
  const range = ([7, 30, 90].includes(Number(rangeParam)) ? Number(rangeParam) : 30) as 7 | 30 | 90;
  const now = new Date();
  const since = daysAgo(range);
  const canView = canViewIndividuals(orgRole);

  const [autonomyIsHidden, oversight, accessCounts, provenance] = await Promise.all([
    orgViewIsHidden(since, canView),
    getOrgOversight(since, canView),
    getGovernanceAccessCounts(since, now),
    getAgentPrProvenance(since, canView),
  ]);
  const { activeGrants, grantsApproved, pendingGrants, transcriptViews } = accessCounts;

  return (
    <div className="space-y-8">
      <PageHeader
        breadcrumb="Org"
        description="How freely agents run, and who can see other people's sessions"
        range={range}
        title="Governance"
      />

      <section className="space-y-3">
        <h2 className="text-sm font-medium text-text">How freely agents run</h2>
        {autonomyIsHidden ? (
          <EmptyState>{VIEW_HIDDEN}</EmptyState>
        ) : oversight.totalSessions === 0 ? (
          <EmptyState>No sessions in this period.</EmptyState>
        ) : (
          <OversightPanel data={oversight} scope="org" />
        )}
      </section>

      <section className="space-y-3">
        <h2 className="text-sm font-medium text-text">Access to other people's sessions</h2>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <Stat
            label="Active grants"
            value={activeGrants.toLocaleString()}
            sub="time-boxed, in effect"
          />
          <Stat
            label="Pending grants"
            value={pendingGrants.toLocaleString()}
            sub="awaiting approval"
            accent={pendingGrants > 0 ? 'warn' : undefined}
          />
          <Stat
            label="Grants approved"
            value={grantsApproved.toLocaleString()}
            sub="in this period"
          />
          <Stat
            label="Transcript views"
            value={transcriptViews.toLocaleString()}
            sub="in this period, all in the audit log"
          />
        </div>
        <p className="text-xs text-text-3">
          Someone other than the owner can read a transcript if the owner shares it, an approved
          grant covers it, or an org admin writes down a reason. Each view is logged and visible to
          the owner. This page can serve as oversight evidence, for example for the EU AI Act (Art.
          14), the NIST AI RMF or SOC 2.
        </p>
      </section>

      {/* R10: provenance + human review of AI-authored code. */}
      <section className="space-y-3">
        <h2 className="text-sm font-medium text-text">Review of pull requests with agent work</h2>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
          <Stat
            label="PRs with agent work"
            value={provenance.total.toLocaleString()}
            sub="in this period"
          />
          <Stat
            label="Awaiting review"
            value={provenance.awaitingReview.toLocaleString()}
            sub="open, no reviewer"
            accent={provenance.awaitingReview > 0 ? 'warn' : undefined}
          />
          <Stat
            label="Merged without review"
            value={provenance.mergedWithoutIndependentReview.toLocaleString()}
            sub="no reviewer other than the author"
            accent={provenance.mergedWithoutIndependentReview > 0 ? 'crit' : 'good'}
          />
        </div>
        {provenance.rows.length === 0 ? (
          <EmptyState>No agent-assisted PRs in this period.</EmptyState>
        ) : (
          <Table
            columns={[
              { label: 'PR' },
              // Names a person, so only for a reader who may see individuals.
              ...(canView ? [{ label: 'Author' }] : []),
              { label: 'State' },
              { label: 'Independent review' },
              { label: 'Sessions' },
            ]}
          >
            {provenance.rows.slice(0, 30).map((r) => (
              <Row key={`${r.repoOwner}/${r.repoName}#${r.prNumber}`}>
                <Cell>
                  <span className="text-text-3">
                    {r.repoOwner}/{r.repoName}
                  </span>{' '}
                  #{r.prNumber}
                  {r.reverted && <span className="ml-1 text-crit">(reverted)</span>}
                </Cell>
                {canView && <Cell className="text-text-2">{r.authorLogin}</Cell>}
                <Cell className="text-text-2">{r.state}</Cell>
                <Cell>
                  {r.reviewedByOther ? (
                    <span className="inline-flex items-center gap-1 text-good">
                      <CheckIcon size={12} /> yes
                    </span>
                  ) : r.awaitingReview ? (
                    <span className="text-warn">awaiting</span>
                  ) : (
                    <span className="text-crit">no</span>
                  )}
                </Cell>
                <Cell className="text-text-2">{r.sessionCount}</Cell>
              </Row>
            ))}
          </Table>
        )}
        <p className="text-xs text-text-3">
          "Independent review" = at least one reviewer other than the PR author (SOC 2 CC8.1
          separation of duties). Agent assistance is inferred from linked telemetry sessions.
        </p>
      </section>
    </div>
  );
}
