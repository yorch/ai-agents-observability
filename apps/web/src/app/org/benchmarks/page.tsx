import { TriangleDownIcon, TriangleUpIcon } from '@/components/icons';
import { HiddenNote, HiddenOrgView } from '@/components/team-org/HiddenGroups';
import { PageHeader } from '@/components/team-org/PageHeader';
import { Card, Cell, EmptyState, Method, Row, Table } from '@/components/ui';
import { fmtFriction, fmtUsdSession } from '@/lib/fmt';
import { getTeamBenchmarks, orgViewIsHidden } from '@/lib/org-queries';
import { canViewIndividuals, isOrgAdmin, requireOrgViewer } from '@/lib/roles';
import { teamHref } from '@/lib/team-path';
import { daysAgo } from '@/lib/time';

export const metadata = { title: 'Benchmarks · Org' };
export const dynamic = 'force-dynamic';

function delta(value: number, median: number, lowerIsBetter = false): 'above' | 'below' | 'at' {
  const pct = median > 0 ? Math.abs(value - median) / median : 0;
  if (pct < 0.1) {
    return 'at';
  }
  const better = lowerIsBetter ? value < median : value > median;
  return better ? 'above' : 'below';
}

function DeltaBadge({
  label,
  lowerIsBetter = false,
  median,
  value,
}: {
  label: string;
  lowerIsBetter?: boolean;
  median: number;
  value: number;
}) {
  const dir = delta(value, median, lowerIsBetter);
  const color = dir === 'above' ? 'text-good' : dir === 'below' ? 'text-warn' : 'text-text-2';
  // The org median is the baseline this whole chip is ABOUT, and it lived only
  // in `title` — so the one number that makes the comparison meaningful was
  // hover-only. Direction was a triangle plus a colour, neither of which has an
  // accessible name. The label spells all three out; the icons stay decorative.
  const direction = dir === 'above' ? 'above' : dir === 'below' ? 'below' : 'at';
  return (
    <span
      role="img"
      className={`inline-flex items-center gap-1 font-mono text-xs ${color}`}
      title={`Org median: ${median}`}
      aria-label={`${label}: ${direction} the org median of ${median}`}
    >
      {label}
      {dir === 'above' ? (
        <TriangleUpIcon size={9} />
      ) : dir === 'below' ? (
        <TriangleDownIcon size={9} />
      ) : (
        <span className="text-[10px]">–</span>
      )}
    </span>
  );
}

export default async function OrgBenchmarksPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string }>;
}) {
  const { orgRole } = await requireOrgViewer();
  const isAdmin = isOrgAdmin(orgRole);

  const { range: rangeParam } = await searchParams;
  const range = ([7, 30, 90].includes(Number(rangeParam)) ? Number(rangeParam) : 30) as 7 | 30 | 90;
  const weeks = Math.round(range / 7);
  const since = daysAgo(range);
  const canView = canViewIndividuals(orgRole);
  if (await orgViewIsHidden(since, canView)) {
    return <HiddenOrgView range={range} title="Benchmarks" />;
  }
  const { teams, medians } = await getTeamBenchmarks(since, canView, weeks);

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb="Org"
        description="Teams next to each other and to the org median. Only teams with 5 or more sessions"
        range={range}
        title="Benchmarks"
      />

      {/* Org median reference */}
      <Card title="Org medians">
        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          <MedianCard
            label="Cost per session"
            value={medians.avgCostPerSession > 0 ? fmtUsdSession(medians.avgCostPerSession) : '—'}
          />
          <MedianCard
            label="Median friction"
            value={medians.frictionP50 != null ? fmtFriction(medians.frictionP50) : '—'}
          />
          <MedianCard
            label="Sessions per developer per week"
            value={medians.sessionsPerUserPerWeek.toFixed(1)}
          />
          <MedianCard
            label="Tool success rate"
            value={
              medians.toolSuccessRate !== null
                ? `${(medians.toolSuccessRate * 100).toFixed(1)}%`
                : 'not reported'
            }
          />
        </div>
        <p className="inline-flex flex-wrap items-center gap-1 text-xs text-text-3 mt-3">
          In the table, <TriangleUpIcon size={9} className="text-good" /> means better than the org
          median and <TriangleDownIcon size={9} className="text-crit" /> worse. Better is a lower
          cost, less friction, more sessions or more tool calls that succeed.
        </p>
      </Card>

      {/* Benchmark table */}
      <HiddenNote noun="team" rows={teams} />
      {teams.length === 0 ? (
        teams.hidden ? null : (
          <EmptyState>
            No team has 5 sessions yet from developers who share with the org in this period.
          </EmptyState>
        )
      ) : (
        <Card title="Team comparison" contentClassName="space-y-3">
          <Table
            columns={[
              { label: 'Team' },
              { align: 'right', label: 'Sessions' },
              { align: 'right', label: 'Developers' },
              { align: 'right', label: 'Sessions / dev / week' },
              { align: 'right', label: 'Cost / session' },
              { align: 'right', label: 'Median friction' },
              { align: 'right', label: 'Tool success' },
            ]}
          >
            {teams.map((t) => (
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
                  {t.sessionCount}
                </Cell>
                <Cell num className="text-text-2">
                  {t.userCount}
                </Cell>
                <Cell num>
                  <DeltaBadge
                    label={t.sessionsPerUserPerWeek.toFixed(1)}
                    median={medians.sessionsPerUserPerWeek}
                    value={t.sessionsPerUserPerWeek}
                    lowerIsBetter={false}
                  />
                </Cell>
                <Cell num>
                  <DeltaBadge
                    label={fmtUsdSession(t.avgCostPerSession)}
                    median={medians.avgCostPerSession}
                    value={t.avgCostPerSession}
                    lowerIsBetter={true}
                  />
                </Cell>
                <Cell num>
                  {t.frictionP50 != null ? (
                    <DeltaBadge
                      label={fmtFriction(t.frictionP50)}
                      median={medians.frictionP50 ?? 0}
                      value={t.frictionP50}
                      lowerIsBetter={true}
                    />
                  ) : (
                    <span className="text-text-3 text-xs">—</span>
                  )}
                </Cell>
                <Cell num>
                  {t.toolSuccessRate !== null && medians.toolSuccessRate !== null ? (
                    <DeltaBadge
                      label={`${(t.toolSuccessRate * 100).toFixed(1)}%`}
                      median={medians.toolSuccessRate}
                      value={t.toolSuccessRate}
                      lowerIsBetter={false}
                    />
                  ) : (
                    <span className="text-text-3 text-xs">not reported</span>
                  )}
                </Cell>
              </Row>
            ))}
          </Table>
        </Card>
      )}

      <Method summary="How these numbers are calculated">
        <ul className="list-disc space-y-1 pl-5">
          <li>Sessions per developer per week: the average over the team, in this period.</li>
          <li>Cost per session: the average cost of a session.</li>
          <li>
            Median friction: half of the sessions scored lower. 0 is smooth, 1 is stuck. Needs at
            least 2 scored sessions.
          </li>
          <li>Tool success: tool calls that did not fail, of those with a known result.</li>
        </ul>
        <p>
          A person who is in two teams counts in both. Teams are compared within the org, never with
          outside numbers.
        </p>
      </Method>
    </div>
  );
}

function MedianCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="space-y-0.5">
      <p className="text-xs text-text-3">{label}</p>
      <p className="text-lg font-semibold font-mono">{value}</p>
    </div>
  );
}
