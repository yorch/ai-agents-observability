import { parseDayBound } from '@ai-agents-observability/schemas';
import { FilterChips } from '@/components/FilterChips';
import { RangeProblem } from '@/components/RangeProblem';
import { TeamSessionsTable } from '@/components/team/TeamSessionsTable';
import { ActiveSessionStream } from '@/components/team-org/ActiveSessionStream';
import { teamPopulation } from '@/components/team-org/PageHeader';
import { TeamOverlapNote } from '@/components/team-org/TeamOverlapNote';
import { Button, Card, Field, FilterPanel, Input, PageHeader, Select } from '@/components/ui';
import { teamTitle } from '@/lib/page-title';
import { parsePageParam } from '@/lib/pagination';
import { dayFilterLabel, dayInputValue, dayRangeProblem } from '@/lib/reporting-range';
import { requireTeamLead } from '@/lib/roles';
import { pageParams, textParam } from '@/lib/route-params';
import { enumLabel, SESSION_STATUSES } from '@/lib/session-labels';
import { teamHref } from '@/lib/team-path';
import { listTeamSessions, resolveTeamVisibility } from '@/lib/team-queries';
import { listTrendRepos } from '@/lib/trend-queries';

export function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  return teamTitle(params, 'Sessions');
}

export const dynamic = 'force-dynamic';

type SearchParams = Partial<Record<'from' | 'page' | 'repo' | 'status' | 'to', string | string[]>>;

const CHIP_LABELS: Record<string, string> = {
  from: 'From',
  repo: 'Repo',
  status: 'Status',
  to: 'To',
};

export default async function TeamSessionsPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const [{ slug }, search] = await Promise.all([pageParams(params), searchParams]);
  const { teamId, teamName } = await requireTeamLead(slug);

  const { visibleIds, totalCount } = await resolveTeamVisibility(teamId);
  const page = parsePageParam(textParam(search.page));
  const statusRaw = textParam(search.status);
  const status = SESSION_STATUSES.find((s) => s === statusRaw);
  const rangeProblem = dayRangeProblem(search.from, search.to);
  const from = rangeProblem ? undefined : textParam(search.from) || undefined;
  const to = rangeProblem ? undefined : textParam(search.to) || undefined;

  const dateFrom = parseDayBound(from, 'start');
  const dateTo = parseDayBound(to, 'end');
  const repo = textParam(search.repo) || undefined;

  const [{ sessions, total }, repos] = await Promise.all([
    listTeamSessions(visibleIds, {
      from: dateFrom,
      page,
      repo,
      status,
      to: dateTo,
    }),
    listTrendRepos(visibleIds),
  ]);

  // Active filters as removable chips, and a pager that carries them — dropping
  // filters on page 2 has shipped in this app before.
  const active: Record<string, string | undefined> = {
    from,
    repo,
    status,
    to,
  };
  const basePath = teamHref(slug, 'sessions');
  const chipValue = (key: string, value: string) => {
    if (key === 'status') {
      return enumLabel(value);
    }
    return key === 'from' || key === 'to' ? dayFilterLabel(value) : value;
  };
  const chips = Object.entries(active)
    .filter(([, value]) => Boolean(value))
    .map(([key, value]) => {
      const query = new URLSearchParams();
      for (const [k, v] of Object.entries(active)) {
        if (v && k !== key) {
          query.set(k, v);
        }
      }
      const qs = query.toString();
      return {
        href: qs ? `?${qs}` : basePath,
        label: `${CHIP_LABELS[key]}: ${chipValue(key, value ?? '')}`,
      };
    });

  const hrefFor = (nextPage: number) => {
    const query = new URLSearchParams();
    for (const [k, v] of Object.entries(active)) {
      if (v) {
        query.set(k, v);
      }
    }
    query.set('page', String(nextPage));
    return `?${query.toString()}`;
  };

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb={teamName}
        description={
          <>
            {total.toLocaleString()} {total === 1 ? 'session' : 'sessions'} ·{' '}
            {from || to ? 'in the dates below' : 'all time'} ·{' '}
            {teamPopulation(visibleIds.length, totalCount)}
          </>
        }
        title="Sessions"
      />

      <TeamOverlapNote />
      <RangeProblem problem={rangeProblem} shown="all dates" />

      {/* Leads had pagination and nothing else, while /me/sessions has a full
          facet set over the same shape of data — and the report drilled in here
          with a window this page then ignored. */}
      <FilterPanel label="Session filters">
        <div className="grid gap-3 md:grid-cols-4">
          <Field label="Repo" htmlFor="team-repo-filter">
            <Select id="team-repo-filter" name="repo" defaultValue={repo ?? ''}>
              <option value="">All repos</option>
              {repos.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Status" htmlFor="team-status-filter">
            <Select id="team-status-filter" name="status" defaultValue={status ?? ''}>
              <option value="">All statuses</option>
              {SESSION_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {enumLabel(s)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="From" htmlFor="team-from-filter">
            <Input
              id="team-from-filter"
              type="date"
              name="from"
              defaultValue={dayInputValue(dateFrom)}
            />
          </Field>
          <Field label="To" htmlFor="team-to-filter">
            <Input id="team-to-filter" type="date" name="to" defaultValue={dayInputValue(dateTo)} />
          </Field>
        </div>
        <Button type="submit" size="sm">
          Filter
        </Button>
      </FilterPanel>

      <FilterChips chips={chips} clearHref={basePath} />

      {/* E4: Real-time active sessions stream */}
      <Card
        contentClassName="space-y-3"
        title="Active sessions"
        caption="Live view of in-progress sessions for visible team members. Updates every few seconds."
      >
        <ActiveSessionStream slug={slug} />
      </Card>

      <TeamSessionsTable
        sessions={sessions}
        total={total}
        currentPage={page}
        slug={slug}
        hrefFor={hrefFor}
      />
    </div>
  );
}
