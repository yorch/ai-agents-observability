import {
  getPRDetail,
  getUserPRs,
  type PRListItem,
} from '@ai-agents-observability/queries/pr-queries';
import {
  meGetPullRequest,
  meListPullRequests,
  type PullRequestRollup as PullRequestRollupSchema,
} from '@ai-agents-observability/schemas';
import type { z } from 'zod';

import { defineTool, McpToolError } from '../../registry';
import { summariesFor } from './sessions';
import { iso, nextCursor, offsetOf, pageThrough, text, textOrNull, usd } from './shared';

type PullRequestRollup = z.infer<typeof PullRequestRollupSchema>;

/** `getUserPRs` returns this many rows per page (packages/queries/src/pr-queries.ts). */
const PR_PAGE_SIZE = 25;
/** Sessions summarised for one PR, read in one owner-scoped batch. */
const PR_SESSION_CAP = 50;

function rollupOf(p: PRListItem): PullRequestRollup {
  const repo = `${p.repoOwner}/${p.repoName}`;
  return {
    cost_usd: usd(p.totalCostUsd),
    merged_at: iso(p.mergedAt),
    number: p.prNumber,
    repo: text(repo),
    sessions: p.sessionCount,
    state: p.state as PullRequestRollup['state'],
    title: textOrNull(p.title),
    url: text(`https://github.com/${repo}/pull/${p.prNumber}`),
  };
}

export const meListPullRequestsTool = defineTool(meListPullRequests, async (ctx, input) => {
  const userId = ctx.principal.userId;
  const offset = await offsetOf(ctx, input.cursor);
  const fetchPage = (state: 'open' | 'merged' | 'all') => (page: number) =>
    getUserPRs(ctx.db, userId, page, state).then((r) => ({ items: r.items, total: r.total }));

  let items: PRListItem[];
  let total: number;
  if (input.state === 'CLOSED') {
    // `getUserPRs` filters only open, merged or all. CLOSED is read as "all" and filtered here,
    // which loads every page; the function already scans all linked PRs on each call.
    const every: PRListItem[] = [];
    for (let page = 1; ; page++) {
      const res = await fetchPage('all')(page);
      every.push(...res.items);
      if (res.items.length === 0 || page * PR_PAGE_SIZE >= res.total) {
        break;
      }
    }
    const closed = every.filter((p) => p.state === 'CLOSED');
    total = closed.length;
    items = closed.slice(offset, offset + input.limit);
  } else {
    const state = input.state === 'OPEN' ? 'open' : input.state === 'MERGED' ? 'merged' : 'all';
    const res = await pageThrough(fetchPage(state), PR_PAGE_SIZE, offset, input.limit);
    items = res.items;
    total = res.total;
  }

  return {
    items: items.map(rollupOf),
    next_cursor: await nextCursor(ctx, offset + items.length, total),
    truncated: false,
  };
});

export const meGetPullRequestTool = defineTool(meGetPullRequest, async (ctx, input) => {
  const [owner, name, extra] = input.repo.split('/');
  if (!owner || !name || extra !== undefined) {
    throw new McpToolError('invalid_input', 'repo must be owner/name, such as acme/api.');
  }
  const pr = await getPRDetail(ctx.db, ctx.principal.userId, owner, name, input.number);
  if (!pr) {
    throw new McpToolError(
      'not_found',
      'Pull request not found among those linked to your sessions. me_list_pull_requests lists them.',
    );
  }
  const ids = pr.contributingSessionIds.slice(0, PR_SESSION_CAP);
  const sessions = await summariesFor(ctx, ids);
  return {
    pull_request: rollupOf(pr),
    sessions,
    truncated: pr.contributingSessionIds.length > PR_SESSION_CAP,
  };
});
