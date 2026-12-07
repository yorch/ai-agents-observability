import { describe, expect, it } from 'vitest';

import {
  acknowledgeAlert,
  addChannel,
  classifyAlertMutation,
  deleteChannel,
  isSecurityRuleType,
  isThresholdRaise,
  setChannelEnabled,
  setRuleEnabled,
  silenceRule,
  unsilenceRule,
  updateBudgetThreshold,
  updateChannel,
  updateRuleThreshold,
} from '../src/alerts';
import { audits, makeCtx, makeDb, publicResolve } from './admin-fixtures';

const secretRule = {
  enabled: true,
  id: 'r1',
  name: 'Secret exposure surge',
  params: { threshold: 5 },
  ruleType: 'secret_exposure',
};

describe('classifyAlertMutation (F18)', () => {
  it('makes disabling, silencing and raising a security rule tier 2', () => {
    expect(
      classifyAlertMutation({ enabled: false, kind: 'rule_enable', ruleType: 'secret_exposure' }),
    ).toBe(2);
    expect(classifyAlertMutation({ kind: 'rule_silence', ruleType: 'secret_exposure' })).toBe(2);
    expect(
      classifyAlertMutation({
        after: { threshold: 50 },
        before: { threshold: 5 },
        kind: 'rule_params',
        ruleType: 'secret_exposure',
      }),
    ).toBe(2);
  });

  it('treats mcp_token_reuse as a security rule (tier 2 to weaken, tier 1 to strengthen)', () => {
    const t = 'mcp_token_reuse';
    expect(classifyAlertMutation({ enabled: false, kind: 'rule_enable', ruleType: t })).toBe(2);
    expect(classifyAlertMutation({ kind: 'rule_silence', ruleType: t })).toBe(2);
    expect(classifyAlertMutation({ kind: 'alert_acknowledge', ruleType: t })).toBe(2);
    expect(
      classifyAlertMutation({
        after: { threshold: 5 },
        before: { threshold: 1 },
        kind: 'rule_params',
        ruleType: t,
      }),
    ).toBe(2);
    expect(classifyAlertMutation({ enabled: true, kind: 'rule_enable', ruleType: t })).toBe(1);
    expect(classifyAlertMutation({ kind: 'rule_unsilence', ruleType: t })).toBe(1);
  });

  it('treats mcp_stepup_denied_burst as a security rule (tier 2 to weaken, tier 1 to strengthen)', () => {
    const t = 'mcp_stepup_denied_burst';
    expect(isSecurityRuleType(t)).toBe(true);
    expect(classifyAlertMutation({ enabled: false, kind: 'rule_enable', ruleType: t })).toBe(2);
    expect(classifyAlertMutation({ kind: 'rule_silence', ruleType: t })).toBe(2);
    expect(
      classifyAlertMutation({
        after: { threshold: 10 },
        before: { threshold: 3 },
        kind: 'rule_params',
        ruleType: t,
      }),
    ).toBe(2);
    expect(classifyAlertMutation({ enabled: true, kind: 'rule_enable', ruleType: t })).toBe(1);
  });

  it('keeps enabling, unsilencing and lowering a security rule at tier 1', () => {
    expect(
      classifyAlertMutation({ enabled: true, kind: 'rule_enable', ruleType: 'secret_exposure' }),
    ).toBe(1);
    expect(classifyAlertMutation({ kind: 'rule_unsilence', ruleType: 'secret_exposure' })).toBe(1);
    expect(
      classifyAlertMutation({
        after: { threshold: 2 },
        before: { threshold: 5 },
        kind: 'rule_params',
        ruleType: 'secret_exposure',
      }),
    ).toBe(1);
  });

  it('leaves non-security rules at tier 1', () => {
    expect(
      classifyAlertMutation({ enabled: false, kind: 'rule_enable', ruleType: 'spend_spike' }),
    ).toBe(1);
    expect(classifyAlertMutation({ kind: 'rule_silence', ruleType: 'spend_spike' })).toBe(1);
    expect(
      classifyAlertMutation({
        after: { budgetUsd: 999 },
        before: { budgetUsd: 1 },
        kind: 'rule_params',
        ruleType: 'budget_threshold',
      }),
    ).toBe(1);
  });

  it('treats a removed or unparseable threshold on a security rule as a raise', () => {
    expect(
      classifyAlertMutation({
        after: {},
        before: { threshold: 5 },
        kind: 'rule_params',
        ruleType: 'secret_exposure',
      }),
    ).toBe(2);
    expect(
      classifyAlertMutation({
        after: { threshold: 'lots' },
        before: { threshold: 5 },
        kind: 'rule_params',
        ruleType: 'secret_exposure',
      }),
    ).toBe(2);
  });

  it('makes every channel add, retarget, enable and delete tier 2; disable tier 1', () => {
    for (const kind of [
      'channel_add',
      'channel_update_target',
      'channel_enable',
      'channel_delete',
      // Disabling every sink switches alert delivery off (review F2).
      'channel_disable',
    ] as const) {
      expect(classifyAlertMutation({ kind })).toBe(2);
    }
    expect(classifyAlertMutation({ kind: 'alert_acknowledge', ruleType: 'spend_spike' })).toBe(1);
    expect(classifyAlertMutation({ kind: 'alert_acknowledge', ruleType: 'secret_exposure' })).toBe(
      2,
    );
    // Unknown rule type fails closed.
    expect(classifyAlertMutation({ kind: 'alert_acknowledge' })).toBe(2);
  });

  it('treats a shorter or removed budget window as loosening (review F6)', () => {
    expect(
      isThresholdRaise({ budgetUsd: 100, windowDays: 30 }, { budgetUsd: 100, windowDays: 1 }),
    ).toBe(true);
    expect(isThresholdRaise({ budgetUsd: 100, windowDays: 30 }, { budgetUsd: 100 })).toBe(true);
    expect(
      isThresholdRaise({ budgetUsd: 100, windowDays: 30 }, { budgetUsd: 100, windowDays: 30 }),
    ).toBe(false);
    expect(
      isThresholdRaise({ budgetUsd: 100, windowDays: 7 }, { budgetUsd: 100, windowDays: 30 }),
    ).toBe(false);
    expect(isThresholdRaise({ budgetUsd: 100 }, { budgetUsd: 50, windowDays: 1 })).toBe(true);
  });
});

describe('live role re-check', () => {
  it.each([
    ['demoted', { orgRole: 'MEMBER' }],
    ['deactivated', { deactivatedAt: new Date(), orgRole: 'ORG_ADMIN' }],
    ['missing', null],
  ] as const)('refuses a %s actor and writes nothing', async (_n, role) => {
    const db = makeDb(role);
    const r = await setRuleEnabled(makeCtx(db), { enabled: false, ruleId: 'r1' });
    expect(r).toMatchObject({ code: 'forbidden', ok: false });
    expect(db.alertRule.update).not.toHaveBeenCalled();
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });

  it('checks the role inside the transaction', async () => {
    const db = makeDb();
    db.alertRule.findUnique.mockResolvedValue(secretRule);
    await setRuleEnabled(makeCtx(db), { enabled: true, ruleId: 'r1' });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    // F1: the in-transaction check is the locked read (FOR NO KEY UPDATE), not a plain findUnique.
    const roleCall = db.$queryRaw.mock.invocationCallOrder[0] as number;
    expect(roleCall).toBeLessThan(db.alertRule.update.mock.invocationCallOrder[0] as number);
    expect(db.lockSql[0]).toContain('FOR NO KEY UPDATE');
    expect(db.user.findUnique).not.toHaveBeenCalled();
  });

  it('refuses a demoted actor before any channel lookup or DNS', async () => {
    const db = makeDb({ orgRole: 'MEMBER' });
    let resolved = false;
    const r = await addChannel(
      makeCtx(db),
      { channelType: 'webhook', target: 'https://example.com/h' },
      {
        resolve: async () => {
          resolved = true;
          return ['93.184.216.34'];
        },
      },
    );
    expect(r).toMatchObject({ code: 'forbidden', ok: false });
    expect(resolved).toBe(false);
  });
});

describe('rules', () => {
  it('toggles a rule, audits before/after, and reports the tier', async () => {
    const db = makeDb();
    db.alertRule.findUnique.mockResolvedValue(secretRule);
    const r = await setRuleEnabled(makeCtx(db), { enabled: false, ruleId: 'r1' });
    expect(r).toEqual({ ok: true, value: { message: 'Rule updated.', tier: 2 } });
    expect(audits(db)).toEqual([
      {
        action: 'ALERT_RULE_CHANGED',
        justification: expect.stringContaining('enabled true -> false'),
      },
    ]);
  });

  it('keeps the legacy not-found and missing-id messages', async () => {
    const db = makeDb();
    db.alertRule.findUnique.mockResolvedValue(null);
    expect(await setRuleEnabled(makeCtx(db), { enabled: true, ruleId: 'x' })).toEqual({
      code: 'not_found',
      message: 'Rule not found — refresh and try again.',
      ok: false,
    });
    expect(await setRuleEnabled(makeCtx(db), { enabled: true, ruleId: '' })).toMatchObject({
      message: 'Missing rule id — refresh and try again.',
    });
  });

  it('silences a security rule as tier 2 with an ALERT_SILENCED row, and rejects bad windows', async () => {
    const db = makeDb();
    db.alertRule.findUnique.mockResolvedValue(secretRule);
    const r = await silenceRule(makeCtx(db), { hours: 72, ruleId: 'r1' });
    expect(r).toEqual({ ok: true, value: { message: 'Rule silenced.', tier: 2 } });
    expect(db.alertRule.update).toHaveBeenCalledWith({
      data: { silencedUntil: new Date('2026-01-04T00:00:00Z') },
      where: { id: 'r1' },
    });
    expect(audits(db)[0]?.action).toBe('ALERT_SILENCED');
    expect(await silenceRule(makeCtx(db), { hours: 5, ruleId: 'r1' })).toMatchObject({
      message: 'Choose a silence window from the list.',
      ok: false,
    });
  });

  it('audits unsilence, which used to be unaudited', async () => {
    const db = makeDb();
    db.alertRule.findUnique.mockResolvedValue(secretRule);
    expect(await unsilenceRule(makeCtx(db), { ruleId: 'r1' })).toMatchObject({ ok: true });
    expect(audits(db)[0]?.action).toBe('ALERT_RULE_CHANGED');
  });

  it('validates and audits a budget threshold, and refuses other rule types', async () => {
    const db = makeDb();
    db.alertRule.findUnique.mockResolvedValue({
      ...secretRule,
      params: {},
      ruleType: 'budget_threshold',
    });
    const ok = await updateBudgetThreshold(makeCtx(db), {
      budgetUsd: '100',
      ruleId: 'r1',
      windowDays: '30',
    });
    expect(ok).toMatchObject({ ok: true, value: { message: 'Threshold saved.' } });
    expect(db.alertRule.update).toHaveBeenCalledWith({
      data: { params: { budgetUsd: 100, windowDays: 30 } },
      where: { id: 'r1' },
    });
    expect(
      await updateBudgetThreshold(makeCtx(db), { budgetUsd: '-1', ruleId: 'r1', windowDays: '30' }),
    ).toMatchObject({ code: 'invalid_input', ok: false });

    db.alertRule.findUnique.mockResolvedValue(secretRule);
    expect(
      await updateBudgetThreshold(makeCtx(db), { budgetUsd: '1', ruleId: 'r1', windowDays: '7' }),
    ).toMatchObject({ code: 'invalid_input', ok: false });
  });

  it('classifies raising a security rule threshold as tier 2 and lowering as tier 1', async () => {
    const db = makeDb();
    db.alertRule.findUnique.mockResolvedValue(secretRule);
    const up = await updateRuleThreshold(makeCtx(db), { ruleId: 'r1', threshold: 50 });
    expect(up).toMatchObject({ ok: true, value: { tier: 2 } });
    const down = await updateRuleThreshold(makeCtx(db), { ruleId: 'r1', threshold: 1 });
    expect(down).toMatchObject({ ok: true, value: { tier: 1 } });
  });

  it('acknowledges with an audit row and keeps the legacy messages', async () => {
    const db = makeDb();
    db.alertEvent.findUnique.mockResolvedValue({ ruleId: 'r1' });
    db.alertRule.findUnique.mockResolvedValue({ ruleType: 'spend_spike' });
    db.alertEvent.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    expect(await acknowledgeAlert(makeCtx(db), { alertId: '7' })).toMatchObject({
      ok: true,
      value: { message: 'Acknowledged.' },
    });
    expect(audits(db)[0]?.action).toBe('ALERT_ACKNOWLEDGED');
    expect(await acknowledgeAlert(makeCtx(db), { alertId: '7' })).toMatchObject({
      message: 'Alert already acknowledged or not found — refresh and try again.',
    });
    expect(await acknowledgeAlert(makeCtx(db), { alertId: 'abc' })).toMatchObject({
      message: 'Missing alert id — refresh and try again.',
    });
  });
});

describe('channels (SSRF finding)', () => {
  it.each([
    ['metadata IP', 'webhook', 'https://169.254.169.254/latest'],
    ['loopback', 'webhook', 'https://127.0.0.1/hook'],
    ['plain http', 'webhook', 'http://example.com/hook'],
    ['credentials', 'webhook', 'https://user:pw@example.com/hook'],
    ['wrong slack host', 'slack_webhook', 'https://example.com/services/T/B/x'],
    ['bad email', 'email', 'a@b, c@d.com'],
  ])('addChannel refuses %s', async (_n, channelType, target) => {
    const db = makeDb();
    const r = await addChannel(makeCtx(db), { channelType, target }, { resolve: publicResolve });
    expect(r).toMatchObject({ code: 'invalid_input', ok: false });
    expect(db.alertChannelConfig.create).not.toHaveBeenCalled();
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });

  it('refuses a hostname that resolves to a private address', async () => {
    const db = makeDb();
    const r = await addChannel(
      makeCtx(db),
      { channelType: 'webhook', target: 'https://rebind.example.com/h' },
      { resolve: async () => ['10.0.0.5'] },
    );
    expect(r).toMatchObject({ code: 'invalid_input', ok: false });
  });

  it('adds a valid channel and audits it with the URL redacted to its host', async () => {
    const db = makeDb();
    db.alertChannelConfig.create.mockImplementation(async ({ data }: { data: object }) => ({
      id: 'c1',
      ...data,
    }));
    const url = 'https://hooks.slack.com/services/T000/B000/SECRETTOKEN';
    const r = await addChannel(
      makeCtx(db),
      { channelType: 'slack_webhook', target: url },
      { resolve: publicResolve },
    );
    expect(r).toMatchObject({
      ok: true,
      value: { channelId: 'c1', message: 'Channel added.', tier: 2 },
    });
    expect(db.alertChannelConfig.create).toHaveBeenCalledWith({
      data: { channelType: 'slack_webhook', config: { webhookUrl: url }, enabled: true },
    });
    const [row] = audits(db);
    expect(row?.action).toBe('ALERT_CHANNEL_CHANGED');
    expect(row?.justification).toContain('hooks.slack.com');
    expect(row?.justification).not.toContain('SECRETTOKEN');
    expect(row?.justification).not.toContain('/services/');
  });

  it('honours the policy sink list (mcp blocks raw webhook)', async () => {
    const db = makeDb();
    const ctx = makeCtx(db);
    ctx.policy = { ...ctx.policy, allowedAlertSinks: ['email', 'slack_webhook'] };
    const r = await addChannel(
      ctx,
      { channelType: 'webhook', target: 'https://example.com/h' },
      { resolve: publicResolve },
    );
    expect(r).toMatchObject({ code: 'policy_denied', ok: false });
  });

  it('updateChannel validates the new target and audits the retarget without the path', async () => {
    const db = makeDb();
    db.alertChannelConfig.findUnique.mockResolvedValue({
      channelType: 'webhook',
      config: { url: 'https://old.example.com/secret-path' },
      enabled: true,
      id: 'c1',
    });
    const bad = await updateChannel(
      makeCtx(db),
      { channelId: 'c1', target: 'https://192.168.1.1/x' },
      { resolve: publicResolve },
    );
    expect(bad).toMatchObject({ code: 'invalid_input', ok: false });
    expect(db.alertChannelConfig.update).not.toHaveBeenCalled();

    const ok = await updateChannel(
      makeCtx(db),
      { channelId: 'c1', target: 'https://new.example.com/other-secret' },
      { resolve: publicResolve },
    );
    expect(ok).toMatchObject({ ok: true, value: { tier: 2 } });
    const j = audits(db)[0]?.justification ?? '';
    expect(j).toContain('old.example.com');
    expect(j).toContain('new.example.com');
    expect(j).not.toContain('secret-path');
    expect(j).not.toContain('other-secret');
  });

  it('re-validates a stored legacy target when enabling and refuses a bad one', async () => {
    const db = makeDb();
    db.alertChannelConfig.findUnique.mockResolvedValue({
      channelType: 'webhook',
      config: { url: 'http://169.254.169.254/latest/meta-data' },
      enabled: false,
      id: 'c1',
    });
    const r = await setChannelEnabled(
      makeCtx(db),
      { channelId: 'c1', enabled: true },
      { resolve: publicResolve },
    );
    expect(r).toMatchObject({ code: 'invalid_input', ok: false });
    expect(db.alertChannelConfig.update).not.toHaveBeenCalled();
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });

  it('enables a valid stored target (tier 2) and disables without validating (tier 1)', async () => {
    const db = makeDb();
    db.alertChannelConfig.findUnique.mockResolvedValue({
      channelType: 'webhook',
      config: { url: 'https://example.com/h' },
      enabled: false,
      id: 'c1',
    });
    const on = await setChannelEnabled(
      makeCtx(db),
      { channelId: 'c1', enabled: true },
      { resolve: publicResolve },
    );
    expect(on).toMatchObject({ ok: true, value: { tier: 2 } });
    const off = await setChannelEnabled(
      makeCtx(db),
      { channelId: 'c1', enabled: false },
      {
        resolve: async () => {
          throw new Error('must not resolve on disable');
        },
      },
    );
    expect(off).toMatchObject({ ok: true, value: { tier: 2 } });
    expect(audits(db).map((a) => a.action)).toEqual([
      'ALERT_CHANNEL_CHANGED',
      'ALERT_CHANNEL_CHANGED',
    ]);
  });

  it('refuses enabling when the target changed after validation (conflict)', async () => {
    const db = makeDb();
    db.alertChannelConfig.findUnique
      .mockResolvedValueOnce({
        channelType: 'webhook',
        config: { url: 'https://example.com/h' },
        enabled: false,
        id: 'c1',
      })
      .mockResolvedValueOnce({
        channelType: 'webhook',
        config: { url: 'https://evil.example.com/h' },
        enabled: false,
        id: 'c1',
      });
    const r = await setChannelEnabled(
      makeCtx(db),
      { channelId: 'c1', enabled: true },
      { resolve: publicResolve },
    );
    expect(r).toMatchObject({ code: 'conflict', ok: false });
    expect(db.alertChannelConfig.update).not.toHaveBeenCalled();
  });

  it('deletes with an audit row naming only the host', async () => {
    const db = makeDb();
    db.alertChannelConfig.findUnique.mockResolvedValue({
      channelType: 'slack_webhook',
      config: { webhookUrl: 'https://hooks.slack.com/services/T/B/TOKEN' },
      enabled: true,
      id: 'c1',
    });
    const r = await deleteChannel(makeCtx(db), { channelId: 'c1' });
    expect(r).toMatchObject({ ok: true, value: { message: 'Channel removed.', tier: 2 } });
    expect(audits(db)[0]?.justification).not.toContain('TOKEN');
    db.alertChannelConfig.findUnique.mockResolvedValue(null);
    expect(await deleteChannel(makeCtx(db), { channelId: 'c1' })).toMatchObject({
      message: 'Channel not found — refresh and try again.',
    });
  });

  it('rolls back (propagates) when the audit insert fails', async () => {
    const db = makeDb();
    db.alertRule.findUnique.mockResolvedValue(secretRule);
    db.auditLog.create.mockRejectedValue(new Error('audit down'));
    await expect(setRuleEnabled(makeCtx(db), { enabled: true, ruleId: 'r1' })).rejects.toThrow(
      'audit down',
    );
  });
});
