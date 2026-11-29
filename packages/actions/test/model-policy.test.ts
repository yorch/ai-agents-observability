import { describe, expect, it } from 'vitest';

import { setAllowedModels, setCheapCategories, setModelTierOverride } from '../src/model-policy';
import { audits, makeCtx, makeDb } from './admin-fixtures';

describe('model policy writes', () => {
  it('merges a tier override, audits MODEL_POLICY_CHANGED with the previous tier', async () => {
    const db = makeDb();
    db.modelPolicy.findUnique.mockResolvedValue({ tierOverrides: { 'model-a': 'premium' } });
    const r = await setModelTierOverride(makeCtx(db), {
      agentType: 'CLAUDE_CODE',
      model: 'model-b',
      tier: 'economy',
    });
    expect(r).toEqual({ ok: true, value: { message: 'model-b set to economy tier.' } });
    const arg = db.modelPolicy.upsert.mock.calls[0][0];
    expect(arg.update.tierOverrides).toEqual({ 'model-a': 'premium', 'model-b': 'economy' });
    expect(arg.update.updatedByUserId).toBe('admin-1');
    expect(audits(db)).toEqual([
      {
        action: 'MODEL_POLICY_CHANGED',
        justification: expect.stringContaining('"model-b" to the economy tier'),
      },
    ]);
  });

  it('clears an override and rejects bad input with the legacy messages', async () => {
    const db = makeDb();
    db.modelPolicy.findUnique.mockResolvedValue({ tierOverrides: { m: 'economy' } });
    expect(
      await setModelTierOverride(makeCtx(db), { agentType: 'CLAUDE_CODE', model: 'm', tier: '' }),
    ).toEqual({
      ok: true,
      value: { message: 'Override cleared for m.' },
    });
    expect(db.modelPolicy.upsert.mock.calls[0][0].update.tierOverrides).toEqual({});
    expect(
      await setModelTierOverride(makeCtx(db), { agentType: 'nope', model: 'm', tier: '' }),
    ).toMatchObject({
      message: 'Unknown agent "nope".',
    });
    expect(
      await setModelTierOverride(makeCtx(db), { agentType: 'CLAUDE_CODE', model: ' ', tier: '' }),
    ).toMatchObject({
      message: 'Missing model.',
    });
    expect(
      await setModelTierOverride(makeCtx(db), {
        agentType: 'CLAUDE_CODE',
        model: 'm',
        tier: 'gold',
      }),
    ).toMatchObject({
      ok: false,
    });
  });

  it('sets the allow-list from comma text or an array, deduped, and audits it', async () => {
    const db = makeDb();
    db.modelPolicy.findUnique.mockResolvedValue({ allowedModels: ['x'] });
    const r = await setAllowedModels(makeCtx(db), {
      agentType: 'CLAUDE_CODE',
      models: 'a, b ,a,,',
    });
    expect(r).toEqual({ ok: true, value: { message: 'Allow-list set to 2 model(s).' } });
    expect(db.modelPolicy.upsert.mock.calls[0][0].update.allowedModels).toEqual(['a', 'b']);
    expect(audits(db)[0]?.justification).toContain('1 model(s) before');
    const cleared = await setAllowedModels(makeCtx(db), { agentType: 'CLAUDE_CODE', models: [] });
    expect(cleared).toEqual({
      ok: true,
      value: { message: 'Allow-list cleared — every model is allowed.' },
    });
  });

  it('sets cheap categories and audits', async () => {
    const db = makeDb();
    db.modelPolicy.findUnique.mockResolvedValue(null);
    const r = await setCheapCategories(makeCtx(db), {
      agentType: 'CLAUDE_CODE',
      categories: 'fs_read,search',
    });
    expect(r).toEqual({ ok: true, value: { message: 'Cheap categories set to fs_read, search.' } });
    expect(audits(db)[0]?.action).toBe('MODEL_POLICY_CHANGED');
  });

  it('refuses a demoted actor with no write and no audit row', async () => {
    const db = makeDb({ orgRole: 'VIEWER_AGGREGATE' });
    const r = await setAllowedModels(makeCtx(db), { agentType: 'CLAUDE_CODE', models: 'a' });
    expect(r).toMatchObject({ code: 'forbidden', ok: false });
    expect(db.modelPolicy.upsert).not.toHaveBeenCalled();
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });
});
