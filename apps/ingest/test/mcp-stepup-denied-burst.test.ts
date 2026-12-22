import { describe, expect, it, vi } from 'vitest';

import { applyAlertTransition } from '../src/jobs/alert-transition';
import { evalMcpStepupDeniedBurst } from '../src/jobs/evaluate-alerts';
import { buildAlertPayload } from '../src/lib/notify/payload';

// Prisma-free, like mcp-token-reuse.test.ts: the evaluator's only DB access is one
// $queryRaw over audit_log, so canned rows exercise every branch. The SQL itself
// (sliding window, cursor, HAVING) is exercised against real Postgres by
// mcp-stepup-denied-burst.db.test.ts (RUN_DB_TESTS=1).

type Row = { login: string | null; n: number | bigint; user_id: string | null };
type Db = Parameters<typeof evalMcpStepupDeniedBurst>[0];

const USER = '00000000-0000-4000-8000-000000000001';
const row = (n: number | bigint = 3, user_id: string | null = USER): Row => ({
  login: 'alice',
  n,
  user_id,
});

function dbReturning(rows: Row[], lastSuccess: Date | null = null) {
  const $queryRaw = vi.fn(async () => rows);
  const findFirst = vi.fn(async () => (lastSuccess ? { startedAt: lastSuccess } : null));
  return { $queryRaw, db: { $queryRaw, jobRun: { findFirst } } as unknown as Db, findFirst };
}

describe('evalMcpStepupDeniedBurst', () => {
  it('fires on the default threshold (3) within the default 15 min window', async () => {
    const r = await evalMcpStepupDeniedBurst(dbReturning([row(3)]).db, {});
    expect(r?.severity).toBe('warn');
    expect(r?.details).toMatchObject({
      count: 3,
      distinctUsers: 1,
      lookbackHours: 24,
      threshold: 3,
      windowMinutes: 15,
    });
  });

  it('stays silent when SQL returns no user at or over the threshold', async () => {
    expect(await evalMcpStepupDeniedBurst(dbReturning([]).db, {})).toBeNull();
  });

  it('binds the lookback start, window seconds and threshold to SQL', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
    try {
      const { db, $queryRaw } = dbReturning([row(5)]);
      await evalMcpStepupDeniedBurst(db, { lookbackHours: 6, threshold: 5, windowMinutes: 10 });
      const [stmt] = $queryRaw.mock.calls[0] as unknown as [{ values: unknown[] }];
      const bound = stmt.values.filter((v) => v instanceof Date) as Date[];
      expect(bound.map((d) => d.toISOString())).toEqual([
        '2026-12-01T05:50:00.000Z',
        '2026-12-01T06:00:00.000Z',
      ]);
      expect(stmt.values).toContain(600);
      expect(stmt.values).toContain(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it('looks back from the last successful run, minus one window, capped at 7 days', async () => {
    const now = Date.parse('2026-12-10T12:00:00Z');
    const dates = (stmt: { values: unknown[] }) =>
      stmt.values.filter((v) => v instanceof Date).map((v) => (v as Date).toISOString());
    // Skipped runs: last success 3 days ago, so the cursor is 3 days back, not 24 h.
    const a = dbReturning([row()], new Date('2026-12-07T01:00:00Z'));
    await evalMcpStepupDeniedBurst(a.db, {}, now);
    expect((a.findFirst.mock.calls as unknown[][])[0]?.[0]).toMatchObject({
      where: { jobName: 'evaluate-alerts', status: { in: ['success', 'partial'] } },
    });
    expect(dates((a.$queryRaw.mock.calls[0] as unknown as [{ values: unknown[] }])[0])).toEqual([
      '2026-12-07T00:45:00.000Z',
      '2026-12-07T01:00:00.000Z',
    ]);
    // Ancient cursor: capped at 7 days.
    const b = dbReturning([row()], new Date('2026-10-01T00:00:00Z'));
    const r = await evalMcpStepupDeniedBurst(b.db, {}, now);
    expect(r?.details.evaluatedSince).toBe('2026-12-03T12:00:00.000Z');
    // No successful run yet: lookbackHours fallback.
    const c = dbReturning([row()]);
    const r2 = await evalMcpStepupDeniedBurst(c.db, { lookbackHours: 6 }, now);
    expect(r2?.details.evaluatedSince).toBe('2026-12-10T06:00:00.000Z');
  });

  it('falls back to defaults for junk params', async () => {
    const { db, $queryRaw } = dbReturning([row(3)]);
    const r = await evalMcpStepupDeniedBurst(db, {
      lookbackHours: 'x',
      threshold: 0,
      windowMinutes: -4,
    });
    expect(r?.details).toMatchObject({ lookbackHours: 24, threshold: 3, windowMinutes: 15 });
    const [stmt] = $queryRaw.mock.calls[0] as unknown as [{ values: unknown[] }];
    expect(stmt.values).toContain(900);
  });

  it('reads only audit data and only the one action, per actor', async () => {
    const { db, $queryRaw } = dbReturning([row()]);
    await evalMcpStepupDeniedBurst(db, {});
    const [stmt] = $queryRaw.mock.calls[0] as unknown as [{ strings: string[] }];
    const sql = stmt.strings.join(' ');
    expect(sql).toContain('MCP_STEPUP_DENIED');
    expect(sql).toMatch(/PARTITION BY actor_user_id/);
    expect(sql).not.toMatch(/oauth_tokens|oauth_confirmations|token_hash|approval_nonce|events/);
  });

  it('has a stable dedupe key per offending user set and opens one alert event', async () => {
    const a = await evalMcpStepupDeniedBurst(dbReturning([row()]).db, {});
    const b = await evalMcpStepupDeniedBurst(dbReturning([row(4)]).db, {});
    expect(a?.details.dedupeKey).toBe(b?.details.dedupeKey);
    const other = await evalMcpStepupDeniedBurst(
      dbReturning([row(3, '00000000-0000-4000-8000-000000000002')]).db,
      {},
    );
    expect(other?.details.dedupeKey).not.toBe(a?.details.dedupeKey);

    const open: unknown[] = [];
    const alertEvent = {
      create: vi.fn(async ({ data }: { data: unknown }) => open.push(data)),
      findFirst: vi.fn(async () => (open.length > 0 ? { id: 1n } : null)),
      update: vi.fn(),
    };
    const tdb = { alertEvent } as unknown as Parameters<typeof applyAlertTransition>[0];
    expect(await applyAlertTransition(tdb, 'rule', a)).toBe('fired');
    expect(await applyAlertTransition(tdb, 'rule', b)).toBe('noop');
    expect(open).toHaveLength(1);
  });

  it('caps the reported users and carries ids and logins only', async () => {
    const many = Array.from({ length: 9 }, (_, i) =>
      row(3, `00000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`),
    );
    const r = await evalMcpStepupDeniedBurst(dbReturning(many).db, {});
    expect((r?.details.users as unknown[] | undefined)?.length).toBe(5);
    expect(r?.details.distinctUsers).toBe(9);
    expect(JSON.stringify(r?.details)).not.toMatch(/token|nonce|justification|tool/i);
  });

  it('renders a counts-only channel description', async () => {
    const r = await evalMcpStepupDeniedBurst(dbReturning([row()]).db, {});
    const p = buildAlertPayload(
      { name: 'MCP step-up denied burst', ruleType: 'mcp_stepup_denied_burst' },
      { details: r?.details ?? {}, firedAt: new Date('2026-12-01T12:00:00Z'), severity: 'warn' },
    );
    expect(p.description).toContain('3 MCP step-up approvals were denied');
    expect(JSON.stringify(p)).not.toContain('alice');
    expect(JSON.stringify(p)).not.toContain(USER);
  });
});
