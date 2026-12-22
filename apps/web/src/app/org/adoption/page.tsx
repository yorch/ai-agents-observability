import { HeldRows, HiddenOrgView } from '@/components/team-org/HiddenGroups';
import { PageHeader } from '@/components/team-org/PageHeader';
import { BarChart, Card, CardEmpty, Cell, Row, Stat, Table } from '@/components/ui';
import { fmtDate, fmtDayShort, fmtUsd } from '@/lib/fmt';
import {
  getActiveUsersTrend,
  getAdoptionByTeam,
  getOrgSummary,
  getSessionFrequencyDistribution,
  orgViewIsHidden,
} from '@/lib/org-queries';
import { canViewIndividuals, isOrgAdmin, requireOrgViewer } from '@/lib/roles';
import { teamHref } from '@/lib/team-path';
import { daysAgo } from '@/lib/time';

export const metadata = { title: 'Adoption · Org' };
export const dynamic = 'force-dynamic';

export default async function OrgAdoptionPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string }>;
}) {
  const { orgRole } = await requireOrgViewer();
  const isAdmin = isOrgAdmin(orgRole);

  const { range: rangeParam } = await searchParams;
  const range = ([7, 30, 90].includes(Number(rangeParam)) ? Number(rangeParam) : 30) as 7 | 30 | 90;
  const since = daysAgo(range);
  const canView = canViewIndividuals(orgRole);
  if (await orgViewIsHidden(since, canView)) {
    return <HiddenOrgView range={range} title="Adoption" />;
  }

  const [summary, weeklyTrend, adoptionByTeam, frequencyDist] = await Promise.all([
    getOrgSummary(since),
    getActiveUsersTrend(since, 'week'),
    getAdoptionByTeam(since, canView),
    getSessionFrequencyDistribution(since, canView),
  ]);

  // A bucket without a count is hidden, so the others do not add up to everybody.
  const anyBucketHidden = frequencyDist.some((b) => b.userCount === null);
  const maxFreq = Math.max(...frequencyDist.map((b) => b.userCount ?? 0), 1);
  const totalUsersInDist = frequencyDist.reduce((s, b) => s + (b.userCount ?? 0), 0);

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb="Org"
        description="Who uses AI coding agents, and how often"
        range={range}
        title="Adoption"
      />

      {/* Summary cards */}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <Stat
          label="Active developers"
          sub="with at least one session"
          value={summary.activeUsers.toString()}
        />
        <Stat
          label="Sessions"
          sub="started in this period"
          value={summary.sessionCount.toString()}
        />
        <Stat
          label="Sessions per developer"
          sub="average, active developers"
          value={
            summary.activeUsers > 0 ? (summary.sessionCount / summary.activeUsers).toFixed(1) : '—'
          }
        />
        <Stat
          label="Cost per session"
          sub="average"
          value={
            summary.sessionCount > 0 && summary.totalCostUsd > 0
              ? fmtUsd(summary.totalCostUsd / summary.sessionCount)
              : '—'
          }
        />
      </div>

      {/* Weekly active users trend */}
      <Card
        title="Weekly active developers"
        caption="Developers with at least one session that week."
      >
        {weeklyTrend.length === 0 ? (
          <CardEmpty>No active developers in this period.</CardEmpty>
        ) : (
          <ActiveDevelopersChart trend={weeklyTrend} />
        )}
      </Card>

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        {/* Session frequency distribution */}
        <Card contentClassName="space-y-3">
          <h2 className="font-display text-sm font-semibold text-text">Session frequency</h2>
          <p className="text-xs text-text-3">
            How many developers use their agents often, sometimes or not at all.
          </p>
          {totalUsersInDist === 0 && !anyBucketHidden ? (
            <CardEmpty>No sessions in this period.</CardEmpty>
          ) : (
            <div className="space-y-2 pt-1">
              {frequencyDist.map((b) => {
                const users = b.userCount;
                const pct = ((users ?? 0) / totalUsersInDist) * 100;
                const barWidth = ((users ?? 0) / maxFreq) * 100;
                return (
                  <div key={b.bucket} className="space-y-1">
                    <div className="flex justify-between text-xs">
                      <span className="text-text-2">{b.bucket}</span>
                      <span className="text-text-2">
                        {users === null
                          ? 'hidden to protect individuals'
                          : `${users} ${users === 1 ? 'developer' : 'developers'}${anyBucketHidden ? '' : ` · ${pct.toFixed(0)}%`}`}
                      </span>
                    </div>
                    <div className="h-2 rounded-full bg-surface-2">
                      <div
                        className={`h-full rounded-full ${b.bucket === 'Inactive' ? 'bg-surface-3' : 'bg-accent-muted'}`}
                        style={{ width: `${barWidth}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </Card>

        {/* Adoption by team */}
        <Card contentClassName="space-y-3">
          <h2 className="font-display text-sm font-semibold text-text">Adoption by team</h2>
          <p className="text-xs text-text-3">
            Share of the members who share activity with the org that had at least one session in
            this period.
          </p>
          <HeldRows
            empty={<CardEmpty>No team activity in this period.</CardEmpty>}
            noun="team"
            rows={adoptionByTeam}
          >
            {(shown) => (
              <Table
                columns={[
                  { label: 'Team' },
                  { align: 'right', label: 'Active' },
                  { align: 'right', label: 'Sharing' },
                  { align: 'right', label: 'Rate' },
                ]}
              >
                {shown.map((t) => (
                  <Row key={t.teamSlug}>
                    <Cell>
                      {isAdmin ? (
                        <a href={teamHref(t.teamSlug)} className="text-accent hover:underline">
                          {t.teamName}
                        </a>
                      ) : (
                        t.teamName
                      )}
                    </Cell>
                    <Cell num className="text-text-2">
                      {t.adoptionRate === null ? '—' : t.activeUsers}
                    </Cell>
                    <Cell num className="text-text-2">
                      {t.sharingMembers}
                    </Cell>
                    <Cell num>
                      {t.adoptionRate === null ? (
                        <span className="text-text-3">Not shared</span>
                      ) : (
                        <AdoptionBadge rate={t.adoptionRate} />
                      )}
                    </Cell>
                  </Row>
                ))}
              </Table>
            )}
          </HeldRows>
        </Card>
      </div>

      <p className="text-xs text-text-3 text-center pt-2">
        Only developers who share activity with the org are counted here.
      </p>
    </div>
  );
}

function ActiveDevelopersChart({ trend }: { trend: { activeUsers: number; day: Date }[] }) {
  return (
    <>
      <BarChart
        data={trend.map((t) => ({
          label: fmtDayShort(new Date(t.day)),
          values: [t.activeUsers],
        }))}
        format={(v) => v.toLocaleString()}
        integer
        series={['Active developers']}
        xTitle="Week starting (UTC)"
        yTitle="Active developers"
      />
      <details className="mt-4 text-sm text-text-2">
        <summary className="cursor-pointer text-text-3">View chart data</summary>
        <Table
          columns={[{ label: 'Week starting' }, { align: 'right', label: 'Active developers' }]}
        >
          {trend.map((t) => (
            <Row key={t.day.toISOString()}>
              <Cell>{fmtDate(new Date(t.day))}</Cell>
              <Cell num>{t.activeUsers.toLocaleString()}</Cell>
            </Row>
          ))}
        </Table>
      </details>
    </>
  );
}

function AdoptionBadge({ rate }: { rate: number }) {
  const pct = (rate * 100).toFixed(0);
  const color = rate >= 0.7 ? 'text-good' : rate >= 0.4 ? 'text-warn' : 'text-text-3';
  return <span className={`font-mono ${color}`}>{pct}%</span>;
}
