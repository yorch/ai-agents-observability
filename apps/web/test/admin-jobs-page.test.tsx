import { MAINTENANCE_JOBS } from '@ai-agents-observability/schemas';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { configs, history } = vi.hoisted(() => ({
  configs: [] as Record<string, unknown>[],
  history: [] as Record<string, unknown>[],
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/queries-config', () => ({}));
vi.mock('@/lib/roles', () => ({ requireOrgAdmin: async () => ({ user: { id: 'admin' } }) }));
vi.mock('@/lib/web-action-ctx', () => ({ toActionResult: vi.fn(), webActionCtx: vi.fn() }));
vi.mock('@/lib/judge-queries', () => ({
  getJudgeSpend: async () => ({ costUsd: 0, scoredSessions: 0 }),
}));
vi.mock('@ai-agents-observability/queries/page-queries/admin', () => ({
  getJobConfigsAndRecentRuns: async () => ({ configs }),
}));
vi.mock('@ai-agents-observability/queries/page-queries/admin-ops', () => ({
  getJobRunHistory: async () => history,
}));

import AdminJobsPage from '../src/app/admin/jobs/page';

const cfg = (jobName: string, over = {}) => ({
  enabled: false,
  jobName,
  runHourUtc: 0,
  runMinuteUtc: 0,
  runRequestedAt: null,
  ...over,
});
const render = async () => renderToStaticMarkup(await AdminJobsPage());

describe('one-off maintenance on /admin/jobs', () => {
  beforeEach(() => {
    configs.length = 0;
    history.length = 0;
  });

  it('offers every maintenance job on an install where none was ever run', async () => {
    const html = await render();
    for (const jobName of MAINTENANCE_JOBS) {
      expect(html).toContain(`Run now: ${jobName}`);
    }
  });

  it('lists a job that has a stored row once, with its result and the queued request', async () => {
    configs.push(
      cfg('sweep-abandoned'),
      cfg('repair-claude-usage', { runRequestedAt: new Date('2026-01-02T00:00:00Z') }),
    );
    history.push({
      errorText: 'Checked 9 sessions. 2 counted usage more than once.',
      finishedAt: new Date('2026-01-01T00:01:00Z'),
      jobName: 'repair-claude-usage',
      startedAt: new Date('2026-01-01T00:00:00Z'),
      status: 'success',
    });
    const html = await render();
    expect(html.split('Run now: repair-claude-usage"')).toHaveLength(2);
    expect(html.split('>repair-claude-usage<')).toHaveLength(2);
    expect(html).toContain('Checked 9 sessions. 2 counted usage more than once.');
    expect(html).toContain('queued');
    // A fixed-timer job still has no button.
    expect(html).not.toContain('Run now: sweep-abandoned');
  });
});
