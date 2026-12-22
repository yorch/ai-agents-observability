import { getOwnSessionFacets } from '@ai-agents-observability/queries/page-queries/me';
import {
  agentDisplayName,
  PERMISSION_MODES,
  parseDayBound,
} from '@ai-agents-observability/schemas';
import { FilterChips } from '@/components/FilterChips';
import { SessionsTable } from '@/components/me/SessionsTable';
import { RangeProblem } from '@/components/RangeProblem';
import {
  Button,
  ButtonLink,
  EmptyState,
  Field,
  FilterPanel,
  Input,
  PageHeader,
  Select,
} from '@/components/ui';
import { currentUser, redirectToLogin } from '@/lib/auth';
import { getJiraBase } from '@/lib/config';
import { parsePageParam } from '@/lib/pagination';
import '@/lib/queries-config';
import { dayFilterLabel, dayInputValue, dayRangeProblem } from '@/lib/reporting-range';
import { agentParam, textParam } from '@/lib/route-params';
import { enumLabel, SESSION_STATUSES } from '@/lib/session-labels';
import { type FrictionBand, listDistinctRepos, listSessions } from '@/lib/sessions-queries';

export const metadata = { title: 'Sessions · My agents' };

export const dynamic = 'force-dynamic';

function buildExportUrl(filters: {
  agent?: string | undefined;
  band?: string | undefined;
  from?: string | undefined;
  mode?: string | undefined;
  repo?: string | undefined;
  shape?: string | undefined;
  status?: string | undefined;
  to?: string | undefined;
}): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(filters)) {
    if (v) {
      p.set(k, v);
    }
  }
  return `/api/me/export?${p.toString()}`;
}

function parseBand(s: string | undefined): FrictionBand | undefined {
  return s === 'low' || s === 'medium' || s === 'high' ? s : undefined;
}

/** A repeated param (`?status=A&status=B`) arrives as an array. */
type SearchParams = Partial<
  Record<
    'agent' | 'band' | 'from' | 'mode' | 'page' | 'repo' | 'shape' | 'status' | 'to',
    string | string[]
  >
>;

export default async function SessionsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }

  const params = await searchParams;
  const page = parsePageParam(textParam(params.page));
  const repo = textParam(params.repo) || undefined;
  const statusRaw = textParam(params.status);
  const status = SESSION_STATUSES.find((s) => s === statusRaw);
  const shape = textParam(params.shape) || undefined;
  const agent = agentParam(params.agent);
  const modeRaw = textParam(params.mode);
  const mode = PERMISSION_MODES.find((m) => m === modeRaw);
  const frictionBand = parseBand(textParam(params.band));
  // Unusable dates are dropped and named above the list, not applied as an empty window.
  const rangeProblem = dayRangeProblem(params.from, params.to);
  const from = rangeProblem ? undefined : textParam(params.from) || undefined;
  const to = rangeProblem ? undefined : textParam(params.to) || undefined;
  const dateFrom = parseDayBound(from, 'start');
  const dateTo = parseDayBound(to, 'end');

  const sessionOpts = {
    page,
    ...(repo ? { repo } : {}),
    ...(status ? { status } : {}),
    ...(dateFrom ? { dateFrom } : {}),
    ...(dateTo ? { dateTo } : {}),
    ...(shape ? { shapeLabels: [shape] } : {}),
    ...(agent ? { agentTypes: [agent] } : {}),
    ...(frictionBand ? { frictionBand } : {}),
    ...(mode ? { mode } : {}),
  };

  const [{ sessions, total }, repos, { agentFacets, shapeFacets }] = await Promise.all([
    listSessions(user.id, sessionOpts),
    listDistinctRepos(user.id),
    getOwnSessionFacets(user.id),
  ]);
  const agentTypes = agentFacets.map((f) => f.agentType);
  const shapeLabels = shapeFacets.map((f) => f.shapeLabel as string);

  // One list, so the Clear button, the export URL, and the pager cannot
  // disagree about what counts as a filter.
  const filters = {
    agent,
    band: frictionBand,
    from,
    mode,
    repo,
    shape,
    status,
    to,
  };

  // The pager must carry the active filters, or moving to page 2 clears them.
  const hrefForPage = (n: number) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(filters)) {
      if (v) {
        p.set(k, v);
      }
    }
    p.set('page', String(n));
    return `?${p.toString()}`;
  };

  // Chips mirror the same filter object; each one links to the URL without
  // itself, so removing a facet is one click instead of a form round-trip.
  const CHIP_LABELS: Record<string, string> = {
    agent: 'Agent',
    band: 'Friction',
    from: 'From',
    mode: 'Mode',
    repo: 'Repo',
    shape: 'Shape',
    status: 'Status',
    to: 'To',
  };
  const chipValue = (key: string, value: string) => {
    if (key === 'agent') {
      return agentDisplayName(value);
    }
    if (key === 'from' || key === 'to') {
      return dayFilterLabel(value);
    }
    return key === 'status' || key === 'mode' || key === 'band' ? enumLabel(value) : value;
  };
  const chips = Object.entries(filters)
    .filter(([, v]) => Boolean(v))
    .map(([key, value]) => {
      const p = new URLSearchParams();
      for (const [k, v] of Object.entries(filters)) {
        if (v && k !== key) {
          p.set(k, v);
        }
      }
      const qs = p.toString();
      return {
        href: qs ? `?${qs}` : '/me/sessions',
        label: `${CHIP_LABELS[key]}: ${chipValue(key, value ?? '')}`,
      };
    });
  const hasFilters = chips.length > 0;

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb="Me"
        description={`${total.toLocaleString()} ${total === 1 ? 'session' : 'sessions'} · ${from || to ? 'in the dates below' : 'all time'} · your sessions`}
        title="Sessions"
      />
      <RangeProblem problem={rangeProblem} shown="all dates" />

      {/* These filters wrap badly in a row; the same grid the org search uses
          keeps the labels readable and the controls on one baseline. */}
      <FilterPanel label="Session filters">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Field label="Repo" htmlFor="repo-filter">
            <Select id="repo-filter" name="repo" defaultValue={repo ?? ''}>
              <option value="">All repos</option>
              {repos.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </Select>
          </Field>

          <Field label="Status" htmlFor="status-filter">
            <Select id="status-filter" name="status" defaultValue={status ?? ''}>
              <option value="">All statuses</option>
              {SESSION_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {enumLabel(s)}
                </option>
              ))}
            </Select>
          </Field>

          <Field label="Shape" htmlFor="shape-filter">
            <Select id="shape-filter" name="shape" defaultValue={shape ?? ''}>
              <option value="">All shapes</option>
              {shapeLabels.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </Select>
          </Field>

          <Field label="Friction" htmlFor="band-filter">
            <Select id="band-filter" name="band" defaultValue={frictionBand ?? ''}>
              <option value="">Any</option>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </Select>
          </Field>

          <Field label="Mode" htmlFor="mode-filter">
            <Select id="mode-filter" name="mode" defaultValue={mode ?? ''}>
              <option value="">All modes</option>
              {PERMISSION_MODES.map((m) => (
                <option key={m} value={m}>
                  {enumLabel(m)}
                </option>
              ))}
            </Select>
          </Field>

          {agentTypes.length > 1 && (
            <Field label="Agent" htmlFor="agent-filter">
              <Select id="agent-filter" name="agent" defaultValue={agent ?? ''}>
                <option value="">All agents</option>
                {agentTypes.map((a) => (
                  <option key={a} value={a}>
                    {agentDisplayName(a)}
                  </option>
                ))}
              </Select>
            </Field>
          )}

          <Field label="From" htmlFor="from-filter">
            <Input
              id="from-filter"
              type="date"
              name="from"
              defaultValue={dayInputValue(dateFrom)}
            />
          </Field>

          <Field label="To" htmlFor="to-filter">
            <Input id="to-filter" type="date" name="to" defaultValue={dayInputValue(dateTo)} />
          </Field>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
          <Button type="submit">Filter</Button>

          {Object.values(filters).some(Boolean) && (
            <ButtonLink variant="secondary" href="/me/sessions">
              Clear
            </ButtonLink>
          )}

          <ButtonLink className="ml-auto" variant="secondary" href={buildExportUrl(filters)}>
            Export CSV
          </ButtonLink>
        </div>
      </FilterPanel>

      <FilterChips chips={chips} clearHref="/me/sessions" />

      {sessions.length === 0 ? (
        hasFilters ? (
          <EmptyState
            title="No sessions match these filters"
            action={
              <ButtonLink variant="secondary" href="/me/sessions">
                Clear filters
              </ButtonLink>
            }
          >
            Try removing a filter or widening the date range.
          </EmptyState>
        ) : total > 0 ? (
          // An out-of-range ?page= (stale bookmark, pruned history) is not a
          // first run — the install CTA here would tell an onboarded user to
          // reinstall.
          <EmptyState
            title="Nothing on this page"
            action={
              <ButtonLink variant="secondary" href="/me/sessions">
                Back to page 1
              </ButtonLink>
            }
          >
            Your sessions start on an earlier page.
          </EmptyState>
        ) : (
          <EmptyState
            title="No sessions yet"
            action={<ButtonLink href="/install">Install the hook</ButtonLink>}
          >
            Install the telemetry hook to start tracking your agent sessions.
          </EmptyState>
        )
      ) : (
        <SessionsTable
          sessions={sessions}
          total={total}
          currentPage={page}
          hrefFor={hrefForPage}
          jiraBase={getJiraBase()}
        />
      )}
    </div>
  );
}
