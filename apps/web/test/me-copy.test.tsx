import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { noPrCost, PrStateBadge } from '../src/components/me/PrStateBadge';
import { ShareLink } from '../src/components/me/ShareSessionButton';
import { SummaryCards } from '../src/components/me/SummaryCards';

const searchOwnTranscripts = vi.hoisted(() => vi.fn());
vi.mock('../src/lib/auth', () => ({
  currentUser: async () => ({ id: 'u' }),
  redirectToLogin: vi.fn(),
}));
vi.mock('../src/lib/search-queries', () => ({ MIN_QUERY_LENGTH: 3, searchOwnTranscripts }));

it('does not promise a cost for a PR that was closed without a merge', () => {
  expect(noPrCost('OPEN').cell).toBe('after merge');
  expect(noPrCost('CLOSED').cell).toBe('not merged');
  expect(noPrCost('CLOSED').text).not.toContain('Check back');
});

it('colours the state of a PR as the database stores it', () => {
  expect(renderToStaticMarkup(<PrStateBadge state="MERGED" />)).toContain('text-merged');
  expect(renderToStaticMarkup(<PrStateBadge state="CLOSED" />)).toContain('crit');
});

it('shows the share link as text that can be selected', () => {
  const url = 'https://aiot.example.com/org/sessions/abc';
  expect(renderToStaticMarkup(<ShareLink label="Link" url={url} />)).toContain(`value="${url}"`);
});

describe('SummaryCards', () => {
  const now = { repoCount: 2, sessionCount: 4, totalCostUsd: 3, totalHours: 5 };
  const none = { repoCount: 0, sessionCount: 0, totalCostUsd: 0, totalHours: 0 };
  const cards = (lastWeek: typeof now) =>
    renderToStaticMarkup(<SummaryCards days={365} lastWeek={lastWeek} thisWeek={now} />);

  it('names the previous period only where there is a change to show', () => {
    expect(cards(now).match(/vs previous 365 days/g)).toHaveLength(4);
    expect(cards(none)).not.toContain('vs previous');
    expect(cards(none)).toContain('session time');
  });
});

describe('search', () => {
  beforeEach(() => vi.clearAllMocks());

  it('on a page past the last one, points to page 1 instead of saying nothing matches', async () => {
    const { default: MeSearchPage } = await import('../src/app/me/search/page');
    const html = async (total: number) => {
      searchOwnTranscripts.mockResolvedValue({ pageSize: 10, sessions: [], total });
      const searchParams = Promise.resolve({ page: '99', q: 'zebra' });
      return renderToStaticMarkup(await MeSearchPage({ searchParams }));
    };
    expect(await html(6)).toContain('/me/search?page=1&amp;q=zebra');
    expect(await html(6)).not.toContain('No matching sessions');
    expect(await html(0)).toContain('No matching sessions');
  });
});
