import { JiraLink } from '@/components/JiraLink';
import { HeldRows, HiddenNote } from '@/components/team-org/HiddenGroups';
import { PageHeader } from '@/components/team-org/PageHeader';
import { Card, CardEmpty, Cell, Row, Stat, Table } from '@/components/ui';
import { getConfig, getJiraBase } from '@/lib/config';
import { fmtPct, fmtUsd } from '@/lib/fmt';
import {
  BUG_ISSUE_TYPES,
  getCiCostCorrelation,
  getCommitProvenance,
  getJiraSpend,
  getOrgRoiSummary,
  getRoiByRepo,
} from '@/lib/roi-queries';
import { canViewIndividuals, requireOrgViewer } from '@/lib/roles';
import { hiddenBecause, PR_COST_NOTE, shownRows } from '@/lib/small-groups';
import { daysAgo } from '@/lib/time';

export const metadata = { title: 'ROI · Org' };

export const dynamic = 'force-dynamic';

// Health thresholds, shared by the headline cards and the per-row table cells so a
// single policy change can't leave the two views disagreeing.
const HIGH_REVERT_RATE = 0.05;
const LOW_CI_CLEAN_RATE = 0.8;

/** Null: about too few developers for this reader. */
const avgCost = (usd: number | null) => (usd === null ? 'Hidden' : usd > 0 ? fmtUsd(usd) : '—');

export default async function OrgRoiPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string }>;
}) {
  const { orgRole } = await requireOrgViewer();

  const { range: rangeParam } = await searchParams;
  const range = ([7, 30, 90].includes(Number(rangeParam)) ? Number(rangeParam) : 90) as 7 | 30 | 90;
  const since = daysAgo(range);

  const canView = canViewIndividuals(orgRole);
  const [summary, ci, jira, commits, repoRoi] = await Promise.all([
    getOrgRoiSummary(since, canView),
    getCiCostCorrelation(since, canView),
    getJiraSpend(since, canView),
    getCommitProvenance(since),
    getRoiByRepo(since, canView),
  ]);
  const { epics: epicSpend, issueTypes, projects: projectSpend, tickets: jiraSpend } = jira;
  // Null: about too few developers for this reader. The cards then say so.
  const { businessValue: bizValue, storyPoints } = jira;

  const jiraBase = getJiraBase();

  // Business-value join (Part 2): value delivered = story points × the configured
  // per-point rate, compared against agent spend on the same estimated tickets.
  // The whole section is hidden when VALUE_PER_STORY_POINT is unset.
  const valuePerPoint = getConfig().valuePerStoryPoint;
  const businessValue = (valuePerPoint ?? 0) * (storyPoints?.totalStoryPoints ?? 0);

  // FU2: prefer the real per-issue value synced from Jira (a true external join)
  // over the flat story-point proxy above, whenever the sync has populated it.
  const hasRealValue = bizValue !== null && bizValue.totalValueUsd > 0;
  const valueDeliveredUsd = hasRealValue ? bizValue.totalValueUsd : businessValue;
  const valueSpendUsd = hasRealValue ? bizValue.sessionCostUsd : (storyPoints?.sessionCostUsd ?? 0);
  const valueReturnMultiple = valueSpendUsd > 0 ? valueDeliveredUsd / valueSpendUsd : 0;

  // Bug-work share: spend on Bug/Defect-type tickets over all *classified*
  // ticket spend (Unclassified is excluded from the denominator so an unsynced
  // Jira doesn't masquerade as "0% bug work").
  const classified = shownRows(issueTypes).filter((t) => t.issueType !== 'Unclassified');
  const classifiedSpend = classified.reduce((sum, t) => sum + t.sessionCostUsd, 0);
  const bugSpend = classified
    .filter((t) => BUG_ISSUE_TYPES.has(t.issueType.toLowerCase()))
    .reduce((sum, t) => sum + t.sessionCostUsd, 0);
  const bugShare = classifiedSpend > 0 ? bugSpend / classifiedSpend : null;
  // Multiplier of how much more a CI-failed merge cost vs a clean one.
  const ciCostMultiplier =
    ci.cleanAvgCost && ci.failedAvgCost ? ci.failedAvgCost / ci.cleanAvgCost : null;

  // The proxy is built from the estimates, so it goes with them.
  const valueIsHidden =
    bizValue === null || (!hasRealValue && (valuePerPoint ?? 0) > 0 && storyPoints === null);

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb="Org"
        description="What agent work on pull requests cost, and what it delivered"
        population="all pull requests in the connected repos"
        range={range}
        title="ROI"
      />

      {/* Headline ROI cards */}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <Stat
          label="Cost"
          value={fmtUsd(summary.totalSpendUsd)}
          sub={`${summary.mergedPrs} PRs merged`}
        />
        <Stat
          label="Cost / merged PR"
          value={summary.costPerMergedPr > 0 ? fmtUsd(summary.costPerMergedPr) : '—'}
          sub="average cost of a merged PR"
        />
        <Stat
          label="Reverted cost"
          value={summary.revertedSpendUsd === null ? 'Hidden' : fmtUsd(summary.revertedSpendUsd)}
          sub={`${summary.revertedSpendShare === null ? 'to protect individuals' : `${fmtPct(summary.revertedSpendShare)} of cost`} · ${summary.revertedPrs} ${summary.revertedPrs === 1 ? 'PR' : 'PRs'}`}
          accent={(summary.revertedSpendShare ?? 0) > HIGH_REVERT_RATE ? 'crit' : undefined}
        />
        <Stat
          label="CI-clean merge rate"
          value={fmtPct(summary.ciCleanMergeRate)}
          sub="merged with no failing checks"
          accent={
            summary.ciCleanMergeRate < LOW_CI_CLEAN_RATE && summary.mergedPrs > 0
              ? 'warn'
              : undefined
          }
        />
      </div>

      {/* CI outcome cost correlation */}
      <Card title="CI outcome vs cost" contentClassName="space-y-3">
        {ci.cleanCount === 0 && ci.failedCount === 0 ? (
          <CardEmpty>No merged PRs with cost data in this period.</CardEmpty>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-4">
              <Stat
                label="Clean-CI merges"
                value={avgCost(ci.cleanAvgCost)}
                sub={`avg cost · ${ci.cleanCount} ${ci.cleanCount === 1 ? 'PR' : 'PRs'}`}
                accent="good"
              />
              <Stat
                label="CI-failed merges"
                value={avgCost(ci.failedAvgCost)}
                sub={`avg cost · ${ci.failedCount} ${ci.failedCount === 1 ? 'PR' : 'PRs'}`}
                accent={ciCostMultiplier && ciCostMultiplier > 1 ? 'warn' : undefined}
              />
            </div>
            {(ci.cleanAvgCost === null || ci.failedAvgCost === null) && (
              <p className="text-xs text-text-3">
                {hiddenBecause('worked on one of these two groups of pull requests')} The other one
                would give it away.
              </p>
            )}
            {ciCostMultiplier && ciCostMultiplier > 1 && (
              <p className="text-sm text-text-2">
                PRs that hit a failing check before merging cost{' '}
                <span className="font-semibold text-warn">{ciCostMultiplier.toFixed(1)}×</span> as
                much on average as PRs that passed every time.
              </p>
            )}
          </>
        )}
      </Card>

      {/* Spend by Jira ticket */}
      <Card contentClassName="space-y-3">
        <h2 className="font-display text-sm font-semibold text-text">Cost by Jira ticket</h2>
        <HeldRows
          empty={
            <CardEmpty>
              No PRs or sessions with a Jira key in this period. Jira keys are extracted from branch
              names, PR titles, and PR bodies.
            </CardEmpty>
          }
          noun="ticket"
          rows={jiraSpend}
        >
          {(shown) => (
            <Table
              columns={[
                { label: 'Ticket' },
                { label: 'Status' },
                { align: 'right', label: 'PRs' },
                { align: 'right', label: 'Merged' },
                { align: 'right', label: 'Sessions' },
                { align: 'right', label: 'Session cost' },
                { align: 'right', label: 'PR cost' },
              ]}
            >
              {shown.map((j) => (
                <Row key={j.jiraKey}>
                  <Cell>
                    <span className="font-mono text-xs">
                      <JiraLink jiraBase={jiraBase} jiraKey={j.jiraKey} />
                    </span>
                    {j.summary && (
                      <span className="ml-2 text-xs text-text-2">
                        {j.summary.length > 60 ? `${j.summary.slice(0, 60)}…` : j.summary}
                      </span>
                    )}
                  </Cell>
                  <Cell className="text-xs text-text-2">
                    {j.status ?? '—'}
                    {j.issueType ? ` · ${j.issueType}` : ''}
                  </Cell>
                  <Cell num className="text-text-2">
                    {j.prCount}
                  </Cell>
                  <Cell num className="text-text-2">
                    {j.mergedPrs}
                  </Cell>
                  <Cell num className="text-text-2">
                    {j.sessionCount}
                  </Cell>
                  <Cell num>{fmtUsd(j.sessionCostUsd)}</Cell>
                  <Cell num>{fmtUsd(j.totalCostUsd)}</Cell>
                </Row>
              ))}
            </Table>
          )}
        </HeldRows>
        <p className="text-xs text-text-3">
          Session cost counts every session on the ticket's branch — including work that never
          reached a PR. PR cost is the rollup of sessions linked to the ticket's PRs. Ticket
          status/summary appear once the Jira sync job is configured.
        </p>
      </Card>

      {/* Spend by project */}
      <Card contentClassName="space-y-3">
        <h2 className="font-display text-sm font-semibold text-text">Cost by Jira project</h2>
        <HeldRows
          empty={
            <CardEmpty>
              No tickets with a Jira key in this period. Project cost groups tickets by their key
              prefix (PLAT-123 → PLAT).
            </CardEmpty>
          }
          noun="project"
          rows={projectSpend}
        >
          {(shown) => (
            <Table
              columns={[
                { label: 'Project' },
                { align: 'right', label: 'Tickets' },
                { align: 'right', label: 'Merged PRs' },
                { align: 'right', label: 'Session cost' },
              ]}
            >
              {shown.map((p) => (
                <Row key={p.projectKey}>
                  <Cell>
                    <span className="font-mono text-xs text-text">{p.projectKey}</span>
                    {p.projectName && (
                      <span className="ml-2 text-xs text-text-2">{p.projectName}</span>
                    )}
                  </Cell>
                  <Cell num className="text-text-2">
                    {p.ticketCount}
                  </Cell>
                  <Cell num className="text-text-2">
                    {p.mergedPrs}
                  </Cell>
                  <Cell num>{fmtUsd(p.sessionCostUsd)}</Cell>
                </Row>
              ))}
            </Table>
          )}
        </HeldRows>
        <p className="text-xs text-text-3">
          Grouped by the ticket key's project prefix — works before the Jira sync has run; project
          display names appear once issues are synced.
        </p>
      </Card>

      {/* Spend by epic */}
      <Card contentClassName="space-y-3">
        <h2 className="font-display text-sm font-semibold text-text">Cost by epic</h2>
        <HeldRows
          empty={
            <CardEmpty>
              No epic-level data recorded yet. Epics require the Jira sync job (JIRA_BASE_URL +
              JIRA_API_TOKEN) to have resolved ticket metadata.
            </CardEmpty>
          }
          noun="epic"
          rows={epicSpend}
        >
          {(shown) => (
            <Table
              columns={[
                { label: 'Epic' },
                { align: 'right', label: 'Tickets' },
                { align: 'right', label: 'Merged PRs' },
                { align: 'right', label: 'Session cost' },
              ]}
            >
              {shown.map((e) => (
                <Row key={e.epicKey}>
                  <Cell>
                    <span className="font-mono text-xs">
                      <JiraLink jiraBase={jiraBase} jiraKey={e.epicKey} />
                    </span>
                    {e.epicSummary && (
                      <span className="ml-2 text-xs text-text-2">
                        {e.epicSummary.length > 60
                          ? `${e.epicSummary.slice(0, 60)}…`
                          : e.epicSummary}
                      </span>
                    )}
                  </Cell>
                  <Cell num className="text-text-2">
                    {e.ticketCount}
                  </Cell>
                  <Cell num className="text-text-2">
                    {e.mergedPrs}
                  </Cell>
                  <Cell num>{fmtUsd(e.sessionCostUsd)}</Cell>
                </Row>
              ))}
            </Table>
          )}
        </HeldRows>
      </Card>

      {/* Cost per story point */}
      <Card contentClassName="space-y-3">
        <h2 className="font-display text-sm font-semibold text-text">Cost per story point</h2>
        {storyPoints === null ? (
          <CardEmpty>{hiddenBecause('worked on the estimated tickets')}</CardEmpty>
        ) : storyPoints.totalStoryPoints === 0 ? (
          <p className="text-sm text-text-3">
            No estimated tickets with agent cost in this window. Story points come from the Jira
            sync (JIRA_BASE_URL + JIRA_API_TOKEN); tickets without an estimate are excluded.
          </p>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
              <Stat
                label="Cost / story point"
                value={storyPoints.costPerPoint !== null ? fmtUsd(storyPoints.costPerPoint) : '—'}
                sub="agent cost ÷ estimated points"
              />
              <Stat
                label="Story points delivered"
                value={storyPoints.totalStoryPoints.toLocaleString()}
                sub={`${storyPoints.ticketCount} estimated tickets`}
              />
              <Stat
                label="Attributed cost"
                value={fmtUsd(storyPoints.sessionCostUsd)}
                sub="on estimated tickets"
              />
            </div>
            <p className="text-xs text-text-3">
              Uses the team&rsquo;s own estimates. Only tickets with both an estimate and agent cost
              count.
            </p>
          </>
        )}
      </Card>

      {/* Business value delivered — real per-issue value (Jira value field) when
          available, else the flat story-point proxy (VALUE_PER_STORY_POINT).
          businessValue > 0 iff the proxy is configured (rate > 0) and points were
          delivered, so it stands in for the full proxy-availability check. */}
      {valueIsHidden && (
        <Card title={`Business value delivered (${range}d)`}>
          <CardEmpty>
            {hiddenBecause(
              bizValue === null
                ? 'worked on the tickets with a value'
                : 'worked on the estimated tickets',
            )}
          </CardEmpty>
        </Card>
      )}
      {!valueIsHidden && (hasRealValue || businessValue > 0) && (
        <Card contentClassName="space-y-3">
          <h2 className="font-display text-sm font-semibold text-text">Business value delivered</h2>
          <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
            <Stat
              label="Value delivered"
              value={fmtUsd(valueDeliveredUsd)}
              sub={
                hasRealValue
                  ? `${bizValue.ticketCount} tickets · Jira value field`
                  : `${(storyPoints?.totalStoryPoints ?? 0).toLocaleString()} pts × ${fmtUsd(valuePerPoint ?? 0)}`
              }
            />
            <Stat
              label="Cost"
              value={fmtUsd(valueSpendUsd)}
              sub={hasRealValue ? 'on valued tickets' : 'on estimated tickets'}
            />
            <Stat
              label="Net value"
              value={fmtUsd(valueDeliveredUsd - valueSpendUsd)}
              sub="value − agent cost"
              accent={valueDeliveredUsd - valueSpendUsd >= 0 ? 'good' : 'crit'}
            />
            <Stat
              label="Return multiple"
              value={valueSpendUsd > 0 ? `${valueReturnMultiple.toFixed(1)}×` : '—'}
              sub="value ÷ agent cost"
              accent={valueSpendUsd > 0 ? (valueReturnMultiple >= 1 ? 'good' : 'warn') : undefined}
            />
          </div>
          <p className="text-xs text-text-3">
            {hasRealValue ? (
              <>
                Value comes from the synced Jira value field (<code>JIRA_VALUE_FIELD</code>) — a
                true external join, summed per ticket over tickets that also had agent cost in this
                window.
              </>
            ) : (
              <>
                Value is delivered story points × the configured <code>VALUE_PER_STORY_POINT</code>{' '}
                rate ({fmtUsd(valuePerPoint ?? 0)}/pt) — a directional business-value proxy, only as
                good as your per-point valuation. Compares that against agent cost on the same
                estimated tickets.
              </>
            )}
          </p>
        </Card>
      )}

      {/* Bug vs feature spend */}
      <Card title="Bug vs feature cost" contentClassName="space-y-3">
        <HiddenNote noun="issue type" rows={issueTypes} />
        {classified.length === 0 && issueTypes.hidden ? null : classified.length === 0 ? (
          <p className="text-sm text-text-3">
            No classified tickets in this window. Issue types come from the Jira sync (JIRA_BASE_URL
            + JIRA_API_TOKEN).
          </p>
        ) : (
          <>
            {/* A sum without the hidden types would be wrong, and with them would show them. */}
            {!issueTypes.hidden && (
              <div className="grid grid-cols-2 gap-4">
                <Stat
                  label="Bug-work cost"
                  value={fmtUsd(bugSpend)}
                  sub="sessions on Bug/Defect-type tickets"
                  accent={bugShare !== null && bugShare > 0.3 ? 'warn' : undefined}
                />
                <Stat
                  label="Bug-work share"
                  value={bugShare !== null ? fmtPct(bugShare) : '—'}
                  sub="of classified ticket cost"
                />
              </div>
            )}
            <Table
              columns={[
                { label: 'Issue type' },
                { align: 'right', label: 'Tickets' },
                { align: 'right', label: 'Session cost' },
              ]}
            >
              {shownRows(issueTypes).map((t) => (
                <Row key={t.issueType}>
                  <Cell className="py-2 text-xs text-text">{t.issueType}</Cell>
                  <Cell num className="text-text-2">
                    {t.ticketCount}
                  </Cell>
                  <Cell num>{fmtUsd(t.sessionCostUsd)}</Cell>
                </Row>
              ))}
            </Table>
          </>
        )}
        <p className="text-xs text-text-3">
          This measures agent cost on bug-type tickets — a rework signal — not which PR caused which
          defect. Unclassified rows are tickets the Jira sync hasn't resolved.
        </p>
      </Card>

      {/* Merged-work provenance */}
      <Card contentClassName="space-y-3">
        <h2 className="font-display text-sm font-semibold text-text">Merged-work provenance</h2>
        <div className="grid grid-cols-2 gap-4">
          <Stat
            label="Agent-touched commits"
            value={String(commits.linkedCommits)}
            sub="default-branch commits attributed to a session"
          />
          <Stat
            label="Sessions with merged commits"
            value={String(commits.sessionsWithCommits)}
            sub="sessions whose work landed on the default branch"
          />
        </div>
        <p className="text-xs text-text-3">
          Attribution matches default-branch pushes to sessions by repo, author, and time window —
          it requires the code to have survived review, unlike lines-of-code metrics.
        </p>
      </Card>

      {/* ROI by repo */}
      <Card title="ROI by repo" contentClassName="space-y-3">
        <HeldRows
          empty={<CardEmpty>No merged PRs in this period.</CardEmpty>}
          noun="repo"
          rows={repoRoi}
        >
          {(shown) => (
            <Table
              columns={[
                { label: 'Repo' },
                { align: 'right', label: 'Merged' },
                { align: 'right', label: 'Cost' },
                { align: 'right', label: 'Cost / PR' },
                { align: 'right', label: 'Revert rate' },
                { align: 'right', label: 'CI-clean' },
              ]}
            >
              {shown.map((r) => (
                <Row key={`${r.repoOwner}/${r.repoName}`}>
                  <Cell className="text-xs text-text">
                    {r.repoOwner}/{r.repoName}
                  </Cell>
                  <Cell num className="text-text-2">
                    {r.mergedPrs}
                  </Cell>
                  <Cell num>{fmtUsd(r.mergedSpendUsd)}</Cell>
                  <Cell num>{fmtUsd(r.costPerMergedPr)}</Cell>
                  <Cell
                    num
                    className={`py-2 text-right font-mono ${r.revertRate > HIGH_REVERT_RATE ? 'text-warn' : 'text-text-2'}`}
                  >
                    {fmtPct(r.revertRate)}
                  </Cell>
                  <Cell
                    num
                    className={`py-2 text-right font-mono ${r.ciCleanRate < LOW_CI_CLEAN_RATE ? 'text-warn' : 'text-text-2'}`}
                  >
                    {fmtPct(r.ciCleanRate)}
                  </Cell>
                </Row>
              ))}
            </Table>
          )}
        </HeldRows>
        <p className="text-xs text-text-3">
          Highlighted when the revert rate is above {fmtPct(HIGH_REVERT_RATE)} or the CI-clean rate
          is below {fmtPct(LOW_CI_CLEAN_RATE)}.
        </p>
      </Card>

      <p className="text-xs text-text-3 text-center pt-2">
        {PR_COST_NOTE} Reverted cost is cost that went into PRs later reverted — a rework signal,
        not necessarily waste.
      </p>
    </div>
  );
}
