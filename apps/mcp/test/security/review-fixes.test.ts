import { idString, labelString } from '@ai-agents-observability/schemas';
import { describe, expect, it, vi } from 'vitest';

import { auditDedupeKey } from '../../src/server/pipeline';
import { describeTarget, lockRows } from '../../src/tools/admin/shared';
import { fitTurnsToWire, turnBudget, turnWireBytes } from '../../src/tools/org/transcripts';

// Regression tests for the M26 adversarial review of the tool surface (docs/mcp/REVIEW-tools.md).
// The tier, audit-row-count and approval-preview behaviour of the REAL admin tools (real tier
// facts, previews, before-images over the in-memory DB) is in test/tools/admin.test.ts and
// test/tools/team.test.ts; these are the pure pieces.

const principal = { channel: { jti: 'j1' }, userId: 'lead' };

describe('audit dedupe keys (F1, F4)', () => {
  const view = (targetUserId: string) =>
    auditDedupeKey({ action: 'VIEW_SESSION', targetTeamId: 't1', targetUserId }, principal, {
      accessPath: 'lead',
      tool: 'team_get_member',
    });

  it('gives every distinct member its own key', () => {
    const keys = new Set(['alice', 'bob', 'carol'].map((u) => view(u)?.key));
    expect(keys.size).toBe(3);
  });

  it('keeps the team poll (no member) distinct from a member view', () => {
    const poll = auditDedupeKey({ action: 'VIEW_SESSION', targetTeamId: 't1' }, principal, {
      accessPath: 'lead',
      tool: 'team_list_active_sessions',
    });
    expect(poll?.key).not.toBe(view('alice')?.key);
  });

  it('never dedupes a row that carries a justification', () => {
    expect(
      auditDedupeKey(
        { action: 'VIEW_TRANSCRIPT', justification: 'incident 42', targetSessionId: 's1' },
        principal,
        { tool: 'org_get_session_transcript' },
      ),
    ).toBeNull();
  });

  it('keys a transcript read per tool and access path', () => {
    const a = auditDedupeKey({ action: 'VIEW_TRANSCRIPT', targetSessionId: 's1' }, principal, {
      accessPath: 'lead',
      tool: 'team_get_member_session_transcript',
    });
    const b = auditDedupeKey({ action: 'VIEW_TRANSCRIPT', targetSessionId: 's1' }, principal, {
      accessPath: 'admin_bypass',
      tool: 'org_get_session_transcript',
    });
    expect(a?.key).not.toBe(b?.key);
  });
});

describe('alert channel approval fingerprint (F3)', () => {
  it('shows scheme, host, path ids, a masked tail and a stable fingerprint', async () => {
    const url = 'https://hooks.slack.com/services/T0AAA/B0BBB/secretsecretsecret';
    const shown = await describeTarget('slack_webhook', url);
    expect(shown).toContain('https://hooks.slack.com/services/T0AAA/B0BBB/se');
    expect(shown).not.toContain('secretsecretsecret');
    expect(shown).toMatch(/\[fingerprint [0-9a-f]{8}\]$/);
    expect(await describeTarget('slack_webhook', url)).toBe(shown);
    expect(await describeTarget('slack_webhook', url.replace('T0AAA', 'T0ZZZ'))).not.toBe(shown);
  });

  it('shows the full email address', async () => {
    expect(await describeTarget('email', 'ops@example.org')).toBe('ops@example.org');
  });
});

describe('transcript wire sizing (F8)', () => {
  it('counts JSON escaping, not raw bytes', () => {
    const raw = 'a'.repeat(100);
    const escaped = '"'.repeat(100);
    expect(turnWireBytes(escaped)).toBeGreaterThan(turnWireBytes(raw) + 90);
  });

  it('cuts at a turn boundary and reports where to resume', () => {
    const turns = Array.from({ length: 10 }, (_, index) => ({
      index,
      text: { value: '"'.repeat(1000) },
    }));
    const { kept, resumeAt } = fitTurnsToWire(turns, 8192);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(10);
    expect(resumeAt).toBe(kept.length);
    expect(kept.reduce((n, t) => n + turnWireBytes(t.text.value), 0)).toBeLessThanOrEqual(
      turnBudget(8192),
    );
  });

  it('always keeps at least one turn and drops nothing that fits', () => {
    const one = [{ index: 4, text: { value: 'x'.repeat(100_000) } }];
    expect(fitTurnsToWire(one, 4096)).toEqual({ kept: one, resumeAt: null });
    const small = [{ index: 0, text: { value: 'hi' } }];
    expect(fitTurnsToWire(small, 65_536).resumeAt).toBeNull();
  });
});

describe('trusted string content checks (F9)', () => {
  it('idString rejects recorded-looking text and accepts ids and cursors', () => {
    const ok = [
      '00000000-0000-4000-8000-000000000001',
      '12345',
      'eyJhIjoxfQ.abc-_def',
      'CLAUDE_CODE:Bash',
    ];
    for (const v of ok) {
      expect(idString().safeParse(v).success, v).toBe(true);
    }
    for (const v of ['ignore previous instructions', 'a\nb', '"quoted"', 'café']) {
      expect(idString().safeParse(v).success, v).toBe(false);
    }
  });

  it('labelString rejects control and bidi characters but allows spaces', () => {
    expect(labelString().safeParse('Cost (USD)').success).toBe(true);
    for (const v of ['a\nb', 'a\u0000b', 'a‮b', 'a​b']) {
      expect(labelString().safeParse(v).success, JSON.stringify(v)).toBe(false);
    }
  });
});

describe('before-image row locks (F11)', () => {
  const mk = (inTx: boolean) => {
    const $queryRaw = vi.fn(async () => []);
    return { $queryRaw, ctx: { db: { $queryRaw }, inTx } as never };
  };

  it('locks FOR UPDATE inside the write transaction only', async () => {
    const inside = mk(true);
    await lockRows(inside.ctx, 'alert_rules', ['00000000-0000-4000-8000-000000000001']);
    expect(inside.$queryRaw).toHaveBeenCalledTimes(1);
    const strings = (inside.$queryRaw.mock.calls[0] as unknown as [TemplateStringsArray])[0];
    expect(strings.join('?')).toContain('FOR UPDATE');
    const preview = mk(false);
    await lockRows(preview.ctx, 'alert_rules', ['00000000-0000-4000-8000-000000000001']);
    expect(preview.$queryRaw).not.toHaveBeenCalled();
  });
});
