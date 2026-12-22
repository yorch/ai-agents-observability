import Link from 'next/link';
import { notFound } from 'next/navigation';
import { CostAttributionNote } from '@/components/CostAttributionNote';
import { DailyTrendBars } from '@/components/team-org/DailyTrendBars';
import { DateRangePicker } from '@/components/team-org/DateRangePicker';
import { Card, CardEmpty, Cell, Row, Table } from '@/components/ui';
import { getAttributionCoverage } from '@/lib/attribution-coverage';
import { fmtUsdOrDash, fmtUsdSession } from '@/lib/fmt';
import { paramPart, teamTitle } from '@/lib/page-title';
import { requireTeamLead } from '@/lib/roles';
import { pageParams } from '@/lib/route-params';
import { teamHref } from '@/lib/team-path';
import {
  getTeamSkillCostComparison,
  getTeamSkillDailyTrend,
  getTeamSkillTopUsers,
  getTeamSkillUsage,
  resolveTeamVisibility,
} from '@/lib/team-queries';
import { daysAgo } from '@/lib/time';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string; kind: string; name: string }>;
}) {
  return teamTitle(params, `/${await paramPart(params, 'name')}`, 'Skills');
}

export const dynamic = 'force-dynamic';

export default async function TeamSkillDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string; kind: string; name: string }>;
  searchParams: Promise<{ range?: string }>;
}) {
  const { slug, kind: rawKind, name } = await pageParams(params);
  const { range: rangeParam } = await searchParams;
  const range = ([7, 30, 90].includes(Number(rangeParam)) ? Number(rangeParam) : 30) as 7 | 30 | 90;

  if (rawKind !== 'skill' && rawKind !== 'slash') {
    notFound();
  }
  const kind = rawKind as 'skill' | 'slash';

  const { teamId, teamName } = await requireTeamLead(slug);
  const since = daysAgo(range);

  const { visibleIds } = await resolveTeamVisibility(teamId);
  const [allSkills, trend, topUsers, costRows, coverage] = await Promise.all([
    getTeamSkillUsage(visibleIds, since),
    getTeamSkillDailyTrend(visibleIds, name, kind, since),
    getTeamSkillTopUsers(visibleIds, name, kind, since),
    getTeamSkillCostComparison(visibleIds, name, kind, since),
    getAttributionCoverage(visibleIds, since),
  ]);

  const stat = allSkills.find((s) => s.name === name && s.kind === kind);
  if (!stat && trend.length === 0) {
    notFound();
  }
  const withSkill = costRows.find((r) => r.hasSkill);
  const withoutSkill = costRows.find((r) => !r.hasSkill);

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between">
        <div>
          <p className="text-xs text-text-3 uppercase tracking-wider mb-1">
            <span>{teamName}</span>
            {' / '}
            <Link href={teamHref(slug, 'skills')} className="hover:text-text-2">
              Skills
            </Link>
            {' / '}
            <span className="capitalize">{kind}</span>
          </p>
          <h1 className="font-display text-2xl font-semibold tracking-tight text-text">/{name}</h1>
          <p className="mt-1 text-sm text-text-2">Trailing {range} days</p>
        </div>
        <DateRangePicker range={range} />
      </div>

      {/* Summary cards. The three cost figures are three different claims and
          are never added: "Avg session cost" is the pre-P14-004 proxy (the mean
          cost of whole sessions that used this skill, credited entirely to it),
          while "Turn share" and "Downstream" are two readings of the same real
          dollars — see the caption below. */}
      <div className="grid gap-4 sm:grid-cols-3 lg:grid-cols-5">
        {[
          { label: 'Invocations', value: (stat?.callCount ?? 0).toLocaleString() },
          { label: 'Developers', value: (stat?.distinctUsers ?? 0).toString() },
          {
            label: 'Avg session cost',
            value: stat?.avgSessionCostUsd != null ? fmtUsdSession(stat.avgSessionCostUsd) : '—',
          },
          { label: 'Turn share', value: fmtUsdOrDash(stat?.attributedCostUsd ?? null) },
          { label: 'Downstream', value: fmtUsdOrDash(stat?.downstreamCostUsd ?? null) },
        ].map((c) => (
          <Card key={c.label}>
            <p className="text-xs text-text-3 uppercase tracking-wider">{c.label}</p>
            <p className="mt-1 text-2xl font-semibold font-mono">{c.value}</p>
          </Card>
        ))}
      </div>

      <CostAttributionNote coverage={coverage} />

      <DailyTrendBars points={trend.map((r) => ({ count: r.invocationCount, day: r.day }))} />

      {/* Cost impact */}
      <Card>
        <h3 className="text-xs text-text-3 uppercase tracking-widest mb-4">Cost impact</h3>
        {costRows.length > 0 ? (
          <div className="space-y-3">
            <div className="flex justify-between items-center">
              <span className="text-sm text-text-2">Sessions using /{name}</span>
              <span className="font-mono text-sm text-text">
                {withSkill ? fmtUsdSession(withSkill.avgCostUsd) : '—'}
                <span className="text-text-3 text-xs ml-2">
                  ({withSkill?.sessionCount ?? 0} sessions)
                </span>
              </span>
            </div>
            <div className="flex justify-between items-center">
              <span className="text-sm text-text-2">Sessions without</span>
              <span className="font-mono text-sm text-text-2">
                {withoutSkill ? fmtUsdSession(withoutSkill.avgCostUsd) : '—'}
                <span className="text-text-3 text-xs ml-2">
                  ({withoutSkill?.sessionCount ?? 0} sessions)
                </span>
              </span>
            </div>
            {withSkill && withoutSkill && (
              <div className="pt-2 border-t border-border">
                <p className="text-xs text-text-3">
                  {withSkill.avgCostUsd > withoutSkill.avgCostUsd
                    ? `Sessions using /${name} cost ${((withSkill.avgCostUsd / withoutSkill.avgCostUsd - 1) * 100).toFixed(0)}% more on average. Sessions that use it may be longer or more complex; this is an association, not a cause.`
                    : `Sessions using /${name} cost ${((1 - withSkill.avgCostUsd / withoutSkill.avgCostUsd) * 100).toFixed(0)}% less on average.`}
                </p>
              </div>
            )}
          </div>
        ) : (
          <CardEmpty>No cost data in this period.</CardEmpty>
        )}
      </Card>

      {/* Top users */}
      {topUsers.length > 0 && (
        <Card>
          <h3 className="mb-3 font-mono text-[10px] uppercase tracking-widest text-text-3">
            Top developers
          </h3>
          <Table
            columns={[
              { label: 'Member' },
              { align: 'right', label: 'Invocations', mono: true },
              { align: 'right', label: 'Sessions', mono: true },
            ]}
          >
            {topUsers.map((u, i) => (
              <Row key={u.githubLogin ?? i}>
                <Cell>
                  {u.githubLogin ? (
                    <Link
                      href={teamHref(slug, 'member', u.githubLogin)}
                      className="text-text hover:text-text"
                    >
                      {u.displayName ?? u.githubLogin}
                    </Link>
                  ) : (
                    // The member page is addressed by GitHub login, so there is no link.
                    <p className="text-text">{u.displayName ?? 'Unnamed user'}</p>
                  )}
                  {u.displayName && u.githubLogin && (
                    <p className="text-xs text-text-3">@{u.githubLogin}</p>
                  )}
                </Cell>
                <Cell num className="text-text-2">
                  {u.invocationCount.toLocaleString()}
                </Cell>
                <Cell num className="text-text-2">
                  {u.sessionCount}
                </Cell>
              </Row>
            ))}
          </Table>
        </Card>
      )}
    </div>
  );
}
