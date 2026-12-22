import Link from 'next/link';
import { CostAttributionNote } from '@/components/CostAttributionNote';
import { DailyTrendBars } from '@/components/team-org/DailyTrendBars';
import { HeldRows, HeldStat, HiddenOrgView } from '@/components/team-org/HiddenGroups';
import { PageHeader } from '@/components/team-org/PageHeader';
import {
  DeprecationCandidates,
  SubjectQualityPanel,
} from '@/components/team-org/SubjectQualityPanel';
import { Card, EmptyState, Stat, Table } from '@/components/ui';
import { getAttributionCoverage } from '@/lib/attribution-coverage';
import { fmtUsdOrDash, fmtUsdSession } from '@/lib/fmt';
import {
  getDailySkillVolume,
  getOrgSkillAdopterCount,
  getOrgSkillSequences,
  getSkillAdoptionFunnel,
  getSkillUsage,
  orgViewIsHidden,
  orgVisibleUserIds,
} from '@/lib/org-queries';
import { canViewIndividuals, requireOrgViewer } from '@/lib/roles';
import { shownRows } from '@/lib/small-groups';
import {
  getDeprecationCandidates,
  getSkillQuality,
  getSubjectScoreSeries,
} from '@/lib/subject-quality-queries';
import { daysAgo } from '@/lib/time';

export const metadata = { title: 'Skills · Org' };

export const dynamic = 'force-dynamic';

export default async function OrgSkillsPage({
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
    return <HiddenOrgView range={range} title="Skills" />;
  }

  const visibleIds = await orgVisibleUserIds(since);
  const [skills, funnel, trend, sequences, quality, deprecation, coverage, uniqueAdopters] =
    await Promise.all([
      getSkillUsage(since, canView),
      getSkillAdoptionFunnel(since, canView),
      getDailySkillVolume(since, canView),
      getOrgSkillSequences(since, canView),
      getSkillQuality(visibleIds, since, undefined, canView),
      getDeprecationCandidates(visibleIds, since, canView),
      getAttributionCoverage(visibleIds, since),
      getOrgSkillAdopterCount(since),
    ]);

  // The stored series behind the error-rate column (P13-013). Keyed the same
  // way `scores.subject_id` is, so the panel needs no id-shaping of its own.
  const qualitySeries = await getSubjectScoreSeries('SKILL', shownRows(quality));

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb="Org"
        description="Which skills and slash commands people use, and what follows"
        range={range}
        title="Skills"
      />

      <div className="grid gap-4 sm:grid-cols-3">
        <HeldStat
          label="Unique skills"
          noun="skill"
          rows={skills}
          value={(shown) => shown.length.toString()}
        />
        <HeldStat
          label="Total invocations"
          noun="skill"
          rows={skills}
          value={(shown) => shown.reduce((s, r) => s + r.callCount, 0).toLocaleString()}
        />
        <Stat label="Developers" value={uniqueAdopters.toString()} />
      </div>

      <DailyTrendBars points={trend} />

      <HeldRows
        empty={<EmptyState>No skill activity in this period</EmptyState>}
        noun="skill"
        rows={skills}
      >
        {(shown) => (
          <Card title="All skills">
            <Table
              columns={[
                { label: 'Name' },
                { label: 'Type' },
                { align: 'right', label: 'Invocations', mono: true },
                { align: 'right', label: 'Developers', mono: true },
                // The pre-P14-004 proxy, kept beside the real numbers rather than
                // replaced — retiring it is someone's decision to take.
                { align: 'right', label: 'Avg session $', mono: true },
                // P14-004: two lenses on the same dollars, never a total.
                { align: 'right', label: 'Turn share', mono: true },
                { align: 'right', label: 'Downstream', mono: true },
              ]}
            >
              {shown.map((r) => (
                <tr
                  key={`${r.kind}:${r.name}`}
                  className="border-b border-border-subtle hover:bg-surface-2"
                >
                  <td className="py-2">
                    <Link
                      href={`/org/skills/${r.kind}/${encodeURIComponent(r.name)}`}
                      className="font-mono text-accent hover:opacity-80"
                    >
                      /{r.name}
                    </Link>
                  </td>
                  <td className="py-2 text-xs capitalize text-text-3">{r.kind}</td>
                  <td className="py-2 text-right font-mono text-text-2">
                    {r.callCount.toLocaleString()}
                  </td>
                  <td className="py-2 text-right font-mono text-text-2">{r.distinctUsers}</td>
                  <td className="py-2 text-right font-mono text-text-2">
                    {r.avgSessionCostUsd != null ? fmtUsdSession(r.avgSessionCostUsd) : '—'}
                  </td>
                  <td className="py-2 text-right font-mono text-text-2">
                    {fmtUsdOrDash(r.attributedCostUsd)}
                  </td>
                  <td className="py-2 text-right font-mono text-text-2">
                    {fmtUsdOrDash(r.downstreamCostUsd)}
                  </td>
                </tr>
              ))}
            </Table>
            <CostAttributionNote className="mt-3" coverage={coverage} />
          </Card>
        )}
      </HeldRows>

      <SubjectQualityPanel
        caption={`How sessions that invoked each skill compare with matched sessions that did not, over the last ${range} days.`}
        rows={quality}
        series={qualitySeries}
        subjectNoun="Skill"
        title="Effectiveness"
      />

      <DeprecationCandidates candidates={deprecation} windowDays={range} />

      {(shownRows(funnel).length > 0 || funnel.hidden) && (
        <Card title="Adoption — new and returning developers">
          <HeldRows empty={null} noun="skill" rows={funnel}>
            {(shown) => (
              <Table
                columns={[
                  { label: 'Skill' },
                  { align: 'right', label: 'Active developers', mono: true },
                  { align: 'right', label: 'New', mono: true },
                  { align: 'right', label: 'Returning', mono: true },
                ]}
              >
                {shown.map((r) => (
                  <tr key={r.name} className="border-b border-border-subtle">
                    <td className="py-2 font-mono text-text">/{r.name}</td>
                    <td className="py-2 text-right font-mono text-text-2">{r.recentUsers}</td>
                    <td className="py-2 text-right font-mono text-good">{r.newUsers}</td>
                    <td className="py-2 text-right font-mono text-text-2">{r.returningUsers}</td>
                  </tr>
                ))}
              </Table>
            )}
          </HeldRows>
        </Card>
      )}

      {(shownRows(sequences).length > 0 || sequences.hidden) && (
        <Card title="Common skill sequences">
          <HeldRows empty={null} noun="sequence" rows={sequences}>
            {(shown) => (
              <Table
                columns={[
                  { label: 'From' },
                  { label: 'To' },
                  { align: 'right', label: 'Transitions', mono: true },
                ]}
              >
                {shown.map((r) => (
                  <tr
                    key={`${r.fromSkill}->${r.toSkill}`}
                    className="border-b border-border-subtle"
                  >
                    <td className="py-2 font-mono text-text-2">/{r.fromSkill}</td>
                    <td className="py-2 font-mono text-text-2">/{r.toSkill}</td>
                    <td className="py-2 text-right font-mono text-text-2">
                      {r.transitionCount.toLocaleString()}
                    </td>
                  </tr>
                ))}
              </Table>
            )}
          </HeldRows>
          <p className="mt-3 text-xs text-text-3">
            Most frequent skill-to-skill transitions within the same session.
          </p>
        </Card>
      )}
    </div>
  );
}
