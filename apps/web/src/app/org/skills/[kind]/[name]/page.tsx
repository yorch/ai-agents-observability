import Link from 'next/link';
import { notFound } from 'next/navigation';
import { CostAttributionNote } from '@/components/CostAttributionNote';
import { DailyTrendBars } from '@/components/team-org/DailyTrendBars';
import { DateRangePicker } from '@/components/team-org/DateRangePicker';
import { HiddenNote, HiddenOrgView } from '@/components/team-org/HiddenGroups';
import { SubjectQualityPanel } from '@/components/team-org/SubjectQualityPanel';
import { Card, CardEmpty, Cell, Row, Table } from '@/components/ui';
import { getAttributionCoverage } from '@/lib/attribution-coverage';
import { fmtUsdOrDash, fmtUsdSession } from '@/lib/fmt';
import {
  getOrgSkillCostComparison,
  getOrgSkillDailyTrend,
  getOrgSkillTopUsers,
  getSkillRoi,
  getSkillUsage,
  orgViewIsHidden,
  orgVisibleUserIds,
} from '@/lib/org-queries';
import { paramPart, titleFrom } from '@/lib/page-title';
import { canViewIndividuals, requireOrgViewer } from '@/lib/roles';
import { pageParams } from '@/lib/route-params';
import { getSkillQuality, getSubjectScoreSeries } from '@/lib/subject-quality-queries';
import { daysAgo } from '@/lib/time';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ kind: string; name: string }>;
}) {
  return titleFrom(`/${await paramPart(params, 'name')}`, 'Skills', 'Org');
}

export const dynamic = 'force-dynamic';

export default async function OrgSkillDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ kind: string; name: string }>;
  searchParams: Promise<{ range?: string }>;
}) {
  const { orgRole } = await requireOrgViewer();
  const { kind: rawKind, name } = await pageParams(params);
  const { range: rangeParam } = await searchParams;
  const range = ([7, 30, 90].includes(Number(rangeParam)) ? Number(rangeParam) : 30) as 7 | 30 | 90;

  if (rawKind !== 'skill' && rawKind !== 'slash') {
    notFound();
  }
  const kind = rawKind as 'skill' | 'slash';
  const since = daysAgo(range);
  const canView = canViewIndividuals(orgRole);
  if (await orgViewIsHidden(since, canView)) {
    return <HiddenOrgView range={range} title="Skill" />;
  }

  const visibleIds = await orgVisibleUserIds(since);
  const [allSkills, trend, topUsers, costRows, roiRows, quality, coverage] = await Promise.all([
    getSkillUsage(since, canView),
    getOrgSkillDailyTrend(name, kind, since, canView),
    // Names people, so it is not read at all for an aggregate-only viewer.
    canView ? getOrgSkillTopUsers(name, kind, since) : [],
    getOrgSkillCostComparison(name, kind, since, canView),
    getSkillRoi(since, canView),
    // The org-wide profile, filtered to this subject below: one query definition
    // means the detail page and the index can never disagree about a rate.
    getSkillQuality(visibleIds, since, undefined, canView),
    getAttributionCoverage(visibleIds, since),
  ]);
  const subjectQuality = quality.filter((q) => q.name === name && q.kind === kind);

  const stat = allSkills.find((s) => s.name === name && s.kind === kind);
  if (!stat && trend.length === 0) {
    if (allSkills.hidden || trend.hidden) {
      return <HiddenOrgView range={range} title={`/${name}`} />;
    }
    notFound();
  }
  const withSkill = costRows.find((r) => r.hasSkill);
  const withoutSkill = costRows.find((r) => !r.hasSkill);
  const ciRows = roiRows.filter((r) => r.skillName === name && r.ciStatus != null);
  const ciTotal = ciRows.reduce((s, r) => s + r.sessionCount, 0);

  // The stored series behind the error-rate column (P13-013). Keyed the same
  // way `scores.subject_id` is, so the panel needs no id-shaping of its own.
  const qualitySeries = await getSubjectScoreSeries('SKILL', subjectQuality);

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between">
        <div>
          <p className="text-xs text-text-3 uppercase tracking-wider mb-1">
            <Link href="/org/skills" className="hover:text-text-2">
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

      <HiddenNote noun="day" rows={trend} />
      <DailyTrendBars points={trend.map((r) => ({ count: r.invocationCount, day: r.day }))} />

      <SubjectQualityPanel
        caption={`Sessions that invoked /${name} against matched sessions that did not, over the last ${range} days.`}
        rows={subjectQuality}
        series={qualitySeries}
        subjectNoun="Skill"
        title="Effectiveness"
      />

      <div className="grid grid-cols-2 gap-6">
        {/* Cost impact */}
        <Card>
          <h3 className="text-xs text-text-3 uppercase tracking-widest mb-4">Cost impact</h3>
          <HiddenNote noun="group" rows={costRows} />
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

        {/* CI correlation */}
        {ciRows.length > 0 && (
          <Card>
            <h3 className="text-xs text-text-3 uppercase tracking-widest mb-4">
              CI outcome correlation
            </h3>
            <div className="space-y-2">
              {ciRows.map((r) => (
                <div key={r.ciStatus ?? 'unknown'} className="flex justify-between items-center">
                  <span className="text-sm capitalize text-text-2">{r.ciStatus}</span>
                  <span className="font-mono text-sm text-text-2">
                    {r.sessionCount}{' '}
                    <span className="text-text-3 text-xs">
                      ({ciTotal > 0 ? Math.round((r.sessionCount / ciTotal) * 100) : 0}%)
                    </span>
                  </span>
                </div>
              ))}
            </div>
            <p className="mt-3 text-xs text-text-3">PR CI status for sessions using this skill.</p>
          </Card>
        )}
      </div>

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
                  <p className="text-text">{u.displayName ?? u.githubLogin ?? 'Unnamed user'}</p>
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
