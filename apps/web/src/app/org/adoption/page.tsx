import { HiddenNote, HiddenOrgView } from '@/components/team-org/HiddenGroups';
import { PageHeader } from '@/components/team-org/PageHeader';
import { Card, CardEmpty, Cell, Row, Stat, Table } from '@/components/ui';
import { fmtDayShort, fmtUsd } from '@/lib/fmt';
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

  const maxFreq = Math.max(...frequencyDist.map((b) => b.userCount ?? 0), 1);
  const totalUsersInDist = frequencyDist.reduce((s, b) => s + (b.userCount ?? 0), 0);

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb="Org"
        description={`How the org is ramping on AI coding agents · trailing ${range} days`}
        range={range}
        title="Adoption"
      />

      {/* Summary cards */}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <Stat label={`Active users (${range}d)`} value={summary.activeUsers.toString()} />
        <Stat label={`Total sessions (${range}d)`} value={summary.sessionCount.toString()} />
        <Stat
          label={`Sessions / user (${range}d)`}
          value={
            summary.activeUsers > 0 ? (summary.sessionCount / summary.activeUsers).toFixed(1) : '—'
          }
        />
        <Stat
          label={`Avg cost / session (${range}d)`}
          value={
            summary.sessionCount > 0 && summary.totalCostUsd > 0
              ? fmtUsd(summary.totalCostUsd / summary.sessionCount)
              : '—'
          }
        />
      </div>

      {/* Weekly active users trend */}
      <Card>
        <h2 className="mb-4 font-display text-sm font-semibold text-text">
          Weekly active users (trailing {range} days)
        </h2>
        {weeklyTrend.length === 0 ? (
          <CardEmpty>No active users in this period.</CardEmpty>
        ) : (
          <ActiveUsersBars trend={weeklyTrend} />
        )}
      </Card>

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        {/* Session frequency distribution */}
        <Card contentClassName="space-y-3">
          <h2 className="font-display text-sm font-semibold text-text">
            Session frequency ({range}d)
          </h2>
          <p className="text-xs text-text-3">
            Among org-sharing users — how often are they using their agents?
          </p>
          {totalUsersInDist === 0 ? (
            <CardEmpty>No sessions in this period.</CardEmpty>
          ) : (
            <div className="space-y-2 pt-1">
              {frequencyDist.map((b) => {
                const users = b.userCount;
                const pct = totalUsersInDist > 0 ? ((users ?? 0) / totalUsersInDist) * 100 : 0;
                const barWidth = ((users ?? 0) / maxFreq) * 100;
                return (
                  <div key={b.bucket} className="space-y-1">
                    <div className="flex justify-between text-xs">
                      <span className="text-text-2">{b.bucket}</span>
                      <span className="text-text-2">
                        {users === null
                          ? 'hidden to protect individuals'
                          : `${users} ${users === 1 ? 'user' : 'users'} · ${pct.toFixed(0)}%`}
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
          <h2 className="font-display text-sm font-semibold text-text">
            Team adoption rate ({range}d)
          </h2>
          <p className="text-xs text-text-3">
            Active members / total team members with sessions in the window.
          </p>
          <HiddenNote noun="team" rows={adoptionByTeam} />
          {adoptionByTeam.length === 0 ? (
            adoptionByTeam.hidden ? null : (
              <CardEmpty>No team activity in this period.</CardEmpty>
            )
          ) : (
            <Table
              columns={[
                { label: 'Team' },
                { align: 'right', label: 'Active' },
                { align: 'right', label: 'Total' },
                { align: 'right', label: 'Rate' },
              ]}
            >
              {adoptionByTeam.map((t) => (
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
                    {t.activeUsers}
                  </Cell>
                  <Cell num className="text-text-2">
                    {t.totalMembers}
                  </Cell>
                  <Cell num>
                    <AdoptionBadge rate={t.adoptionRate} />
                  </Cell>
                </Row>
              ))}
            </Table>
          )}
        </Card>
      </div>

      <p className="text-xs text-text-3 text-center pt-2">
        Only users who have opted into org-level metadata sharing are counted in these aggregates.
      </p>
    </div>
  );
}

function ActiveUsersBars({ trend }: { trend: { activeUsers: number; day: Date }[] }) {
  const max = Math.max(...trend.map((t) => t.activeUsers), 1);
  return (
    <div className="flex items-end gap-1 h-24">
      {trend.map((t) => {
        const height = Math.max(4, (t.activeUsers / max) * 96);
        const label = fmtDayShort(new Date(t.day));
        return (
          <div key={t.day.toISOString()} className="flex-1 flex flex-col items-center gap-1">
            <span className="text-[10px] text-text-3">{t.activeUsers}</span>
            <div
              className="w-full rounded-t bg-accent-muted min-h-1"
              style={{ height: `${height}px` }}
              title={`${label}: ${t.activeUsers} active users`}
            />
            <span className="text-[9px] text-text-3">{label}</span>
          </div>
        );
      })}
    </div>
  );
}

function AdoptionBadge({ rate }: { rate: number }) {
  const pct = (rate * 100).toFixed(0);
  const color = rate >= 0.7 ? 'text-good' : rate >= 0.4 ? 'text-warn' : 'text-text-3';
  return <span className={`font-mono ${color}`}>{pct}%</span>;
}
