import { noPrCost, PrStateBadge } from '@/components/me/PrStateBadge';
import {
  Button,
  ButtonLink,
  Cell,
  EmptyState,
  Field,
  Pagination,
  Row,
  Select,
  Stat,
  Table,
} from '@/components/ui';
import { fmtDate, fmtUsd, fmtUsdSession } from '@/lib/fmt';
import { parsePageParam } from '@/lib/pagination';
import { PR_COST_NOTE } from '@/lib/small-groups';
import { ExternalLinkIcon, WarningIcon } from '../../../components/icons';
import { JiraLink } from '../../../components/JiraLink';
import { currentUser, redirectToLogin } from '../../../lib/auth';
import { getJiraBase } from '../../../lib/config';
import type { PRListItem } from '../../../lib/pr-queries';
import { getUserPRs } from '../../../lib/pr-queries';
import { getPrisma } from '../../../lib/prisma';

export const metadata = { title: 'Pull requests · My agents' };

export const dynamic = 'force-dynamic';

const PAGE_SIZE = 25;

type SearchParams = {
  page?: string;
  state?: string;
};

function PRsTable({
  items,
  total,
  currentPage,
  stateFilter,
  jiraBase,
}: {
  items: PRListItem[];
  total: number;
  currentPage: number;
  stateFilter: string;
  jiraBase: string | null;
}) {
  const stateParam = stateFilter && stateFilter !== 'all' ? `&state=${stateFilter}` : '';

  if (items.length === 0) {
    // "No PRs yet" is a first-run message; on an out-of-range page it tells an
    // onboarded user their data is missing when it is simply on page 1.
    if (total > 0) {
      return (
        <EmptyState
          title="Nothing on this page"
          action={
            <ButtonLink variant="secondary" href={`?page=1${stateParam}`}>
              Back to page 1
            </ButtonLink>
          }
        >
          These pull requests start on an earlier page.
        </EmptyState>
      );
    }
    return (
      <EmptyState title="No PRs yet.">
        PRs appear here after the GitHub App is installed and you merge a PR.
      </EmptyState>
    );
  }

  return (
    <div className="space-y-4">
      <Table
        columns={[
          { label: 'PR' },
          { label: 'Repo' },
          { label: 'State' },
          { align: 'right', label: 'Merged' },
          { align: 'right', label: 'Sessions' },
          { align: 'right', label: 'Cost' },
          { align: 'right', label: 'Cost/LOC' },
          { align: 'right', label: 'Checks' },
          { align: 'right', label: 'Jira' },
        ]}
      >
        {items.map((pr) => {
          const detailHref = `/me/prs/${encodeURIComponent(pr.repoOwner)}/${encodeURIComponent(pr.repoName)}/${pr.prNumber}`;
          const githubHref = `https://github.com/${pr.repoOwner}/${pr.repoName}/pull/${pr.prNumber}`;
          return (
            <Row key={`${pr.repoOwner}/${pr.repoName}#${pr.prNumber}`}>
              <Cell className="max-w-[300px]">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <a href={detailHref} className="text-text hover:text-text line-clamp-1">
                    {pr.title ?? `#${pr.prNumber}`}
                  </a>
                  {pr.revertedAt && (
                    <span className="rounded-full bg-crit-soft px-1.5 py-0.5 text-[10px] font-medium text-crit shrink-0">
                      reverted
                    </span>
                  )}
                </div>
                <div className="text-xs text-text-3 mt-0.5">
                  <a
                    href={githubHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 hover:text-text-2"
                  >
                    #{pr.prNumber} <ExternalLinkIcon size={11} />
                  </a>
                </div>
              </Cell>
              <Cell className="text-text-2 text-xs">
                {pr.repoOwner}/{pr.repoName}
              </Cell>
              <Cell className="text-center">
                <PrStateBadge state={pr.state} />
              </Cell>
              <Cell num className="text-text-2 text-xs">
                {fmtDate(pr.mergedAt)}
              </Cell>
              <Cell num className="text-text-2">
                {pr.hasRollup ? pr.sessionCount : '—'}
              </Cell>
              <Cell num className="text-text-2">
                {pr.hasRollup ? fmtUsd(pr.totalCostUsd) : noPrCost(pr.state).cell}
              </Cell>
              <Cell num className="text-text-2 text-xs">
                {pr.costPerLoc != null ? fmtUsdSession(pr.costPerLoc) : '—'}
              </Cell>
              <Cell num>
                {pr.checkFailuresCount > 0 ? (
                  <span className="inline-flex items-center gap-1 text-warn text-xs font-medium">
                    <WarningIcon size={12} /> {pr.checkFailuresCount}
                  </span>
                ) : (
                  <span className="text-text-3 text-xs">—</span>
                )}
              </Cell>
              <Cell num className="text-xs">
                {pr.jiraKey ? (
                  <JiraLink jiraBase={jiraBase} jiraKey={pr.jiraKey} plainClassName="text-text-2" />
                ) : (
                  <span className="text-text-3">—</span>
                )}
              </Cell>
            </Row>
          );
        })}
      </Table>
      <p className="text-xs text-text-3">{PR_COST_NOTE} It is counted when the PR merges.</p>

      <Pagination
        page={currentPage}
        pageSize={PAGE_SIZE}
        total={total}
        hrefFor={(n) => `?page=${n}${stateParam}`}
      />
    </div>
  );
}

export default async function PRsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }

  const params = await searchParams;
  const page = parsePageParam(params.page);
  const stateParam = params.state;
  const stateFilter: 'open' | 'merged' | 'all' =
    stateParam === 'open' || stateParam === 'merged' ? stateParam : 'all';

  const jiraBase = getJiraBase();

  const db = getPrisma();
  const { items, total, totals } = await getUserPRs(db, user.id, page, stateFilter);

  return (
    <div className="space-y-6">
      <h1 className="font-display text-2xl font-semibold tracking-tight text-text">
        Pull requests
      </h1>

      {/* Over every matched PR. A PR's rollup covers all its contributors, so
          the labels say whose cost this is. */}
      {total > 0 && (
        <div className="grid gap-4 sm:grid-cols-3">
          <Stat label="Total PRs" value={String(total)} />
          <Stat label="Cost of these PRs" value={fmtUsd(totals.costUsd)} />
          <Stat
            label="Contributing sessions"
            value={totals.sessionCount.toLocaleString()}
            sub="all contributors"
          />
        </div>
      )}

      {/* Filter bar */}
      <form method="GET" className="flex flex-wrap items-end gap-3">
        <Field label="State" htmlFor="state-filter">
          <Select id="state-filter" name="state" defaultValue={stateFilter}>
            <option value="all">All states</option>
            <option value="open">Open</option>
            <option value="merged">Merged</option>
          </Select>
        </Field>

        <Button type="submit">Filter</Button>

        {stateFilter !== 'all' && (
          <ButtonLink variant="secondary" href="/me/prs">
            Clear
          </ButtonLink>
        )}
      </form>

      <PRsTable
        items={items}
        total={total}
        currentPage={page}
        stateFilter={stateFilter}
        jiraBase={jiraBase}
      />
    </div>
  );
}
