import { getOrgSearchFacets } from '@ai-agents-observability/queries/page-queries/org';
import { agentDisplayName, parseDayBound } from '@ai-agents-observability/schemas';
import Link from 'next/link';
import { FilterChips } from '@/components/FilterChips';
import { StatusBadge } from '@/components/me/StatusBadge';
import { RangeProblem } from '@/components/RangeProblem';
import {
  Button,
  ButtonLink,
  Card,
  Cell,
  EmptyState,
  Field,
  FilterPanel,
  Input,
  PageHeader,
  Pagination,
  Row,
  Select,
  Table,
} from '@/components/ui';
import { auditTranscriptSearch } from '@/lib/audit-transcript-search';
import { fmtDateTime, fmtUsdSession } from '@/lib/fmt';
import { searchSessions, searchTranscripts } from '@/lib/org-queries';
import { parsePageParam } from '@/lib/pagination';
import '@/lib/queries-config';
import { dayFilterLabel, dayInputValue, dayRangeProblem } from '@/lib/reporting-range';
import { canViewIndividuals, requireOrgViewer } from '@/lib/roles';
import { agentParam, textParam, uuidParam } from '@/lib/route-params';

export const metadata = { title: 'Search · Org' };
export const dynamic = 'force-dynamic';

export default async function OrgSearchPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[]>>;
}) {
  const { orgRole, user } = await requireOrgViewer();
  const canView = canViewIndividuals(orgRole);

  const params = singleParams(await searchParams);
  const query = textParam(params.q);
  const userId = uuidParam(params.user);
  const teamId = uuidParam(params.team);
  const repoId = uuidParam(params.repo);
  const model = textParam(params.model) || undefined;
  const toolName = textParam(params.tool) || undefined;
  const jiraKey = textParam(params.jira) || undefined;
  const shape = textParam(params.shape) || undefined;
  const agent = agentParam(params.agent);
  const bandRaw = params.band;
  const frictionBand =
    bandRaw === 'low' || bandRaw === 'medium' || bandRaw === 'high' ? bandRaw : undefined;
  const page = parsePageParam(params.page);

  const rangeProblem = dayRangeProblem(params.from, params.to);
  const dateFrom = rangeProblem ? undefined : parseDayBound(params.from, 'start');
  const dateTo = rangeProblem ? undefined : parseDayBound(params.to, 'end');

  // Load filter options for dropdowns
  const { agentFacets, models, repos, shapeFacets, teams } = await getOrgSearchFacets();

  // Session search (faceted)
  const sessionResults = canView
    ? await searchSessions(
        {
          agentTypes: agent ? [agent] : undefined,
          dateFrom,
          dateTo,
          frictionBand,
          jiraKey,
          model,
          page,
          repoId,
          shapeLabels: shape ? [shape] : undefined,
          teamId,
          toolName,
          userId,
        },
        canView,
      )
    : { page: 1, pageSize: 50, results: [], total: 0 };

  // Transcript FTS search (if query provided)
  const transcriptMatches = query ? await searchTranscripts(query, canView) : [];
  // An excerpt is transcript content: audit the view of each session before rendering
  // any of them, and render none if the audit trail could not be written.
  const transcriptsAudited = await auditTranscriptSearch(user.id, transcriptMatches);
  const transcriptResults = transcriptsAudited ? transcriptMatches : [];

  // Applied-filter chips: each links to the URL without that one facet, with
  // ids resolved to the display names the dropdowns show.
  const CHIP_LABELS: Record<string, string> = {
    agent: 'Agent',
    band: 'Friction',
    from: 'From',
    jira: 'Ticket',
    model: 'Model',
    q: 'Transcript text',
    repo: 'Repo',
    shape: 'Shape',
    team: 'Team',
    to: 'To',
    tool: 'Tool',
    user: 'Developer',
  };
  // A value that was dropped as malformed must not show as applied.
  const applied: Record<string, string | undefined> = {
    ...params,
    agent,
    band: frictionBand,
    from: rangeProblem ? '' : params.from,
    jira: jiraKey,
    model,
    q: query,
    repo: repoId,
    shape,
    team: teamId,
    to: rangeProblem ? '' : params.to,
    tool: toolName,
    user: userId,
  };
  const chips = Object.entries(CHIP_LABELS)
    .map(([key, label]) => ({ key, label, value: applied[key]?.trim() ?? '' }))
    .filter((f) => f.value !== '')
    .map(({ key, label, value }) => {
      let display = value;
      if (key === 'team') {
        display = teams.find((t) => t.id === value)?.name ?? value;
      } else if (key === 'repo') {
        const r = repos.find((x) => x.id === value);
        display = r ? `${r.githubOwner}/${r.githubName}` : value;
      } else if (key === 'user') {
        display = `${value.slice(0, 8)}…`;
      } else if (key === 'agent') {
        display = agentDisplayName(value);
      } else if (key === 'from' || key === 'to') {
        display = dayFilterLabel(value);
      }
      return {
        href: buildUrl(params, { [key]: '', page: '' }),
        label: `${label}: ${display}`,
      };
    });

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb="Org"
        description={`Sessions and transcripts · ${dateFrom || dateTo ? 'in the dates below' : 'all time'} · developers who share activity with the org`}
        title="Search"
      />
      <RangeProblem problem={rangeProblem} shown="all dates" />

      {!canView && (
        <div className="rounded-lg border border-border p-6 text-center text-sm text-text-2">
          Only org admins can search individual sessions. Sessions you were given access to are
          under{' '}
          <Link href="/me/grants" className="text-accent underline underline-offset-2">
            Sharing and access
          </Link>
          .
        </div>
      )}

      {canView && (
        <>
          {/* Filters */}
          <FilterPanel label="Session filters">
            <div className="grid gap-3 md:grid-cols-3">
              <Field label="Team" htmlFor="filter-team">
                <Select id="filter-team" name="team" defaultValue={teamId ?? ''}>
                  <option value="">All teams</option>
                  {teams.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </Select>
              </Field>

              <Field label="Repo" htmlFor="filter-repo">
                <Select id="filter-repo" name="repo" defaultValue={repoId ?? ''}>
                  <option value="">All repos</option>
                  {repos.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.githubOwner}/{r.githubName}
                    </option>
                  ))}
                </Select>
              </Field>

              <Field label="Model" htmlFor="filter-model">
                <Select id="filter-model" name="model" defaultValue={model ?? ''}>
                  <option value="">All models</option>
                  {models.map((m) => (
                    <option key={m.primaryModel ?? ''} value={m.primaryModel ?? ''}>
                      {m.primaryModel}
                    </option>
                  ))}
                </Select>
              </Field>

              <Field label="Tool" htmlFor="filter-tool">
                <Input
                  id="filter-tool"
                  type="text"
                  name="tool"
                  defaultValue={toolName ?? ''}
                  placeholder="e.g. Edit, Bash"
                />
              </Field>

              <Field label="Jira ticket" htmlFor="filter-jira">
                <Input
                  id="filter-jira"
                  type="text"
                  name="jira"
                  defaultValue={jiraKey ?? ''}
                  placeholder="e.g. PROJ-123"
                />
              </Field>

              <Field label="From" htmlFor="filter-from">
                <Input
                  id="filter-from"
                  type="date"
                  name="from"
                  defaultValue={dayInputValue(dateFrom)}
                />
              </Field>

              <Field label="To" htmlFor="filter-to">
                <Input id="filter-to" type="date" name="to" defaultValue={dayInputValue(dateTo)} />
              </Field>

              <Field label="Session shape" htmlFor="filter-shape">
                <Select id="filter-shape" name="shape" defaultValue={shape ?? ''}>
                  <option value="">All shapes</option>
                  {shapeFacets.map((f) => (
                    <option key={f.shapeLabel ?? ''} value={f.shapeLabel ?? ''}>
                      {f.shapeLabel} ({f._count._all})
                    </option>
                  ))}
                </Select>
              </Field>

              <Field label="Friction band" htmlFor="filter-band">
                <Select id="filter-band" name="band" defaultValue={frictionBand ?? ''}>
                  <option value="">Any friction</option>
                  <option value="low">Low (&lt; 0.3)</option>
                  <option value="medium">Medium (0.3–0.6)</option>
                  <option value="high">High (&gt; 0.6)</option>
                </Select>
              </Field>

              <Field label="Agent" htmlFor="filter-agent">
                <Select id="filter-agent" name="agent" defaultValue={agent ?? ''}>
                  <option value="">All agents</option>
                  {agentFacets.map((f) => (
                    <option key={f.agentType} value={f.agentType}>
                      {agentDisplayName(f.agentType)} ({f._count._all})
                    </option>
                  ))}
                </Select>
              </Field>
            </div>

            {/* Transcript FTS */}
            <div className="flex gap-3 pt-2 border-t border-border">
              <Input
                type="text"
                name="q"
                defaultValue={query}
                placeholder="Search transcript content (developers who share transcripts with the org)"
                // A placeholder is not an accessible name, and it disappears on
                // the first keystroke. /me/search already labels its twin.
                aria-label="Search transcript content"
                className="flex-1"
              />
              <Button type="submit">Search</Button>
            </div>
          </FilterPanel>

          <FilterChips chips={chips} clearHref="/org/search" />

          {/* Transcript results */}
          {query && (
            <section className="space-y-3">
              <h2 className="font-display text-sm font-semibold text-text">
                Transcript matches for &quot;{query}&quot;
                {transcriptResults.length >= 20 && (
                  <span className="ml-2 font-body text-xs font-normal text-text-3">top 20</span>
                )}
              </h2>
              {!transcriptsAudited ? (
                <EmptyState title="Transcript matches are unavailable">
                  The audit log could not be written, so no transcript text is shown. Try again in a
                  moment.
                </EmptyState>
              ) : transcriptResults.length === 0 ? (
                <EmptyState>
                  No transcript matches. Only developers who share transcripts with the org are
                  searched.
                </EmptyState>
              ) : (
                <div className="space-y-3">
                  {transcriptResults.map((r) => (
                    <Card key={`${r.sessionId}-${r.messageIdx}`} contentClassName="space-y-2">
                      <div className="flex items-center gap-2 text-xs text-text-3">
                        <span className="font-semibold text-text-2">{r.githubLogin}</span>
                        <span>·</span>
                        <a
                          href={`/org/sessions/${r.sessionId}`}
                          className="text-accent hover:underline font-mono"
                        >
                          {r.sessionId.slice(0, 8)}…
                        </a>
                        <span>· {r.role}</span>
                        {r.ts && <span>· {fmtDateTime(new Date(r.ts))}</span>}
                      </div>
                      <p
                        className="text-sm text-text-2 leading-relaxed"
                        dangerouslySetInnerHTML={{ __html: r.excerpt }}
                      />
                    </Card>
                  ))}
                </div>
              )}
            </section>
          )}

          {/* Session results */}
          <section className="space-y-3">
            <h2 className="font-display text-sm font-semibold text-text">
              Sessions {sessionResults.total > 0 && `(${sessionResults.total})`}
            </h2>
            {query && (
              <p className="text-xs text-text-3">
                Uses the filters above, but not the transcript text.
              </p>
            )}

            {sessionResults.results.length === 0 ? (
              <EmptyState
                title="No sessions match these filters"
                action={
                  chips.length > 0 ? (
                    <ButtonLink variant="secondary" href="/org/search">
                      Clear filters
                    </ButtonLink>
                  ) : undefined
                }
              >
                Try removing a filter or widening the date range.
              </EmptyState>
            ) : (
              <Table
                columns={[
                  { label: 'Developer' },
                  { label: 'Session' },
                  { label: 'Repo' },
                  { label: 'Status' },
                  { align: 'right', label: 'Tool calls' },
                  { align: 'right', label: 'Cost' },
                  { align: 'right', label: 'Started (UTC)' },
                ]}
              >
                {sessionResults.results.map((s) => (
                  <Row key={s.sessionId}>
                    <Cell>
                      {s.githubLogin ?? s.displayName ?? <span className="text-text-3">—</span>}
                    </Cell>
                    <Cell>
                      <a
                        href={`/org/sessions/${s.sessionId}`}
                        className="font-mono text-xs text-accent hover:underline"
                      >
                        {s.sessionId.slice(0, 8)}…
                      </a>
                    </Cell>
                    <Cell className="text-text-2 text-xs">{s.repoName ?? '—'}</Cell>
                    <Cell>
                      <StatusBadge status={s.status} />
                    </Cell>
                    <Cell num className="text-text-2">
                      {s.toolCallCount}
                    </Cell>
                    <Cell num>{fmtUsdSession(s.costUsd)}</Cell>
                    <Cell num className="text-text-2 text-xs">
                      {fmtDateTime(new Date(s.startedAt))}
                    </Cell>
                  </Row>
                ))}
              </Table>
            )}
            <Pagination
              page={page}
              pageSize={sessionResults.pageSize}
              total={sessionResults.total}
              hrefFor={(n) => buildUrl(params, { page: n })}
            />
          </section>
        </>
      )}
    </div>
  );
}

/** The first value of a repeated param: `?q=a&q=b` arrives as an array. */
function singleParams(raw: Record<string, string | string[]>): Record<string, string> {
  return Object.fromEntries(Object.keys(raw).map((key) => [key, textParam(raw[key])]));
}

function buildUrl(current: Record<string, string>, overrides: Record<string, string | number>) {
  const p = new URLSearchParams(current);
  for (const [k, v] of Object.entries(overrides)) {
    if (v === '') {
      p.delete(k);
    } else {
      p.set(k, String(v));
    }
  }
  return `/org/search?${p.toString()}`;
}
