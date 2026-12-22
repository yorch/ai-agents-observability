import { afterEach, describe, expect, it, vi } from 'vitest';

const { approveAllPendingDomain, setOrgRoleDomain, triggerJobDomain, updateJobConfigDomain } =
  vi.hoisted(() => ({
    approveAllPendingDomain: vi.fn(),
    setOrgRoleDomain: vi.fn(async () => ({ ok: true, value: { role: 'ORG_ADMIN' } })),
    triggerJobDomain: vi.fn(async () => ({ ok: true, value: { message: 'Run requested.' } })),
    updateJobConfigDomain: vi.fn(async () => ({ ok: true, value: { message: 'Schedule saved.' } })),
  }));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/roles', () => ({ requireOrgAdmin: async () => ({ user: { id: 'admin' } }) }));
vi.mock('@/lib/web-action-ctx', () => ({
  toActionResult: (
    o: { value: { message?: string } },
    message: (v: { message?: string }) => string | undefined,
  ) => ({ message: message(o.value), ok: true }),
  webActionCtx: async () => ({}),
}));
vi.mock('@ai-agents-observability/actions', async (actual) => ({
  ...(await actual<typeof import('@ai-agents-observability/actions')>()),
  approveAllPending: approveAllPendingDomain,
  setOrgRole: setOrgRoleDomain,
  triggerJob: triggerJobDomain,
  updateJobConfig: updateJobConfigDomain,
}));

import { approveAllPending } from '../src/app/admin/access-grants/actions';
import { triggerJob, updateJobConfig } from '../src/app/admin/jobs/actions';
import { setOrgRole } from '../src/app/admin/org-roles/actions';
import { submitOnce } from '../src/components/ui/ActionForm';
import { plainJobError } from '../src/lib/admin-descriptions';

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    data.set(key, value);
  }
  return data;
};

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('job settings confirmation', () => {
  // Unchecking "Enabled" sends no `enabled` field at all.
  const disable = {
    expected: 'true:1:0',
    jobName: 'evaluate-alerts',
    runHourUtc: '1',
    runMinuteUtc: '0',
  };

  it('saves nothing until a consequential change is confirmed', async () => {
    const asked = await updateJobConfig(form(disable));
    expect(asked).toMatchObject({ confirm: { value: 'false:1:0' }, ok: false });
    expect(updateJobConfigDomain).not.toHaveBeenCalled();

    expect(await updateJobConfig(form({ ...disable, confirm: 'false:1:0' }))).toMatchObject({
      ok: true,
    });
    expect(updateJobConfigDomain).toHaveBeenCalledOnce();
  });

  it('asks before the weekly digest is switched on, and says that it sends', async () => {
    const enable = {
      ...disable,
      enabled: 'on',
      expected: 'false:1:0',
      jobName: 'send-report-digest',
    };
    const asked = await updateJobConfig(form(enable));
    expect(asked).toMatchObject({ confirm: { value: 'true:1:0' }, ok: false });
    expect(asked).toMatchObject({ error: expect.stringContaining('every enabled alert channel') });
    expect(updateJobConfigDomain).not.toHaveBeenCalled();
    // Switching it off, or moving the time of a digest that is on, sends nothing new.
    await updateJobConfig(form({ ...disable, jobName: 'send-report-digest' }));
    await updateJobConfig(form({ ...enable, expected: 'true:2:0' }));
    expect(updateJobConfigDomain).toHaveBeenCalledTimes(2);
  });

  it('asks again when the change is not the one confirmed', async () => {
    const result = await updateJobConfig(
      form({ ...disable, confirm: 'false:1:0', runHourUtc: '5' }),
    );
    expect(result).toMatchObject({ confirm: { value: 'false:5:0' } });
    expect(updateJobConfigDomain).not.toHaveBeenCalled();
  });

  it('does not ask about a harmless job or an unchanged row', async () => {
    await updateJobConfig(form({ ...disable, jobName: 'refresh-caggs' }));
    await updateJobConfig(form({ ...disable, enabled: 'on' }));
    expect(updateJobConfigDomain).toHaveBeenCalledTimes(2);
  });
});

describe('running a job now', () => {
  it.each([
    'send-report-digest',
    'evaluate-alerts',
    'sweep-retention',
    'repair-claude-usage-apply',
    'reprice-events-apply',
  ])('starts %s only after a confirmation for that job', async (jobName) => {
    expect(await triggerJob(form({ jobName }))).toMatchObject({
      confirm: { value: `run:${jobName}` },
      ok: false,
    });
    expect(await triggerJob(form({ confirm: 'run:other', jobName }))).toMatchObject({
      ok: false,
    });
    expect(triggerJobDomain).not.toHaveBeenCalled();
    expect(await triggerJob(form({ confirm: `run:${jobName}`, jobName }))).toMatchObject({
      ok: true,
    });
    expect(triggerJobDomain).toHaveBeenCalledOnce();
  });

  it.each(['refresh-caggs', 'repair-claude-usage'])('runs %s at once', async (jobName) => {
    expect(await triggerJob(form({ jobName }))).toMatchObject({ ok: true });
    expect(triggerJobDomain).toHaveBeenCalledOnce();
  });
});

describe('org admin promotion', () => {
  const promote = { currentRole: 'MEMBER', name: 'Ann', role: 'ORG_ADMIN', userId: 'u1' };

  it('needs a confirmation for that person', async () => {
    expect(await setOrgRole(form(promote))).toMatchObject({ confirm: { value: 'admin:u1' } });
    expect(setOrgRoleDomain).not.toHaveBeenCalled();
    await setOrgRole(form({ ...promote, confirm: 'admin:u1' }));
    expect(setOrgRoleDomain).toHaveBeenCalledOnce();
  });
});

describe('submitOnce', () => {
  it('drops a second submit while the first is running', () => {
    vi.stubGlobal('FormData', class {});
    const dispatch = vi.fn();
    const preventDefault = vi.fn();
    const inFlight = { current: false };
    const event = { currentTarget: 'form' as never, nativeEvent: {} as never, preventDefault };
    submitOnce(event, dispatch, inFlight);
    submitOnce(event, dispatch, inFlight);
    expect(dispatch).toHaveBeenCalledOnce();
    // Both prevented: the second must not fall through to the form's own action.
    expect(preventDefault).toHaveBeenCalledTimes(2);
  });
});

describe('plainJobError', () => {
  it('names a known cause and keeps others to their first line', () => {
    expect(plainJobError('connect ECONNREFUSED 127.0.0.1:9000')).toContain('Could not reach');
    expect(plainJobError('\nInvalid `prisma.x.y()` invocation:\n\nboom')).toContain(
      'database query',
    );
    expect(plainJobError('No notification channel is enabled.\n  at x')).toBe(
      'No notification channel is enabled.',
    );
  });
});

describe('approve all', () => {
  it('reports the requests it closed because nobody matched, and the own ones it left', async () => {
    approveAllPendingDomain.mockResolvedValue({
      ok: true,
      value: { approved: 2, skippedMissingTarget: 1, skippedOwn: 1 },
    });
    const id = '00000000-0000-4000-8000-000000000001';
    const result = await approveAllPending(form({ hours: '24', ids: id }));
    expect(result).toMatchObject({ ok: true });
    expect((result as { message: string }).message).toContain(
      'Closed 1 that matched no account, without giving access.',
    );
    expect((result as { message: string }).message).toContain('Skipped 1 of your own');
  });
});
