import { afterEach, describe, expect, it, vi } from 'vitest';

const { setOrgRoleDomain, triggerJobDomain, updateJobConfigDomain } = vi.hoisted(() => ({
  setOrgRoleDomain: vi.fn(async () => ({ ok: true, value: { role: 'ORG_ADMIN' } })),
  triggerJobDomain: vi.fn(async () => ({ ok: true, value: { message: 'Run requested.' } })),
  updateJobConfigDomain: vi.fn(async () => ({ ok: true, value: { message: 'Schedule saved.' } })),
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/roles', () => ({ requireOrgAdmin: async () => ({ user: { id: 'admin' } }) }));
vi.mock('@/lib/web-action-ctx', () => ({
  toActionResult: (o: { value: { message?: string } }) => ({ message: o.value.message, ok: true }),
  webActionCtx: async () => ({}),
}));
vi.mock('@ai-agents-observability/actions', async (actual) => ({
  ...(await actual<typeof import('@ai-agents-observability/actions')>()),
  setOrgRole: setOrgRoleDomain,
  triggerJob: triggerJobDomain,
  updateJobConfig: updateJobConfigDomain,
}));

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

  it('asks again when the change is not the one confirmed', async () => {
    const result = await updateJobConfig(
      form({ ...disable, confirm: 'false:1:0', runHourUtc: '5' }),
    );
    expect(result).toMatchObject({ confirm: { value: 'false:5:0' } });
    expect(updateJobConfigDomain).not.toHaveBeenCalled();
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


  it('does not ask about a harmless job or an unchanged row', async () => {
    await updateJobConfig(form({ ...disable, jobName: 'refresh-caggs' }));
    await updateJobConfig(form({ ...disable, enabled: 'on' }));
    expect(updateJobConfigDomain).toHaveBeenCalledTimes(2);
  });
});

describe('running a job now', () => {
  it.each(['send-report-digest', 'evaluate-alerts', 'sweep-retention'])(
    'starts %s only after a confirmation for that job',
    async (jobName) => {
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
    },
  );

  it('runs a harmless job at once', async () => {
    expect(await triggerJob(form({ jobName: 'refresh-caggs' }))).toMatchObject({ ok: true });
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
