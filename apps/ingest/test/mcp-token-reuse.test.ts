import { describe, expect, it, vi } from 'vitest';

import { applyAlertTransition } from '../src/jobs/alert-transition';
import { evalMcpTokenReuse } from '../src/jobs/evaluate-alerts';
import { buildAlertPayload } from '../src/lib/notify/payload';

// Prisma-free, like disallowed-model.test.ts: the evaluator's only DB access is
// one $queryRaw over audit_log, so canned rows exercise every branch.

type Row = {
  client_id: string | null;
  client_name: string | null;
  login: string | null;
  n: number | bigint;
  user_id: string | null;
};
type Db = Parameters<typeof evalMcpTokenReuse>[0];

const USER = '00000000-0000-4000-8000-000000000001';
const CLIENT = '00000000-0000-4000-8000-0000000000c1';
const row = (n = 1): Row => ({
  client_id: CLIENT,
  client_name: 'Test client',
  login: 'alice',
  n,
  user_id: USER,
});

function dbReturning(rows: Row[]) {
  const $queryRaw = vi.fn(async () => rows);
  return { $queryRaw, db: { $queryRaw } as unknown as Db };
}

describe('evalMcpTokenReuse', () => {
  it('fires critical on a single reuse event with the default threshold', async () => {
    const { db } = dbReturning([row()]);
    const r = await evalMcpTokenReuse(db, {});
    expect(r?.severity).toBe('critical');
    expect(r?.details).toMatchObject({
      count: 1,
      distinctClients: 1,
      distinctUsers: 1,
      threshold: 1,
      windowHours: 24,
    });
  });

  it('stays silent when there are no reuse rows', async () => {
    const { db } = dbReturning([]);
    expect(await evalMcpTokenReuse(db, {})).toBeNull();
  });

  it('honours a raised threshold (count must reach it)', async () => {
    expect(await evalMcpTokenReuse(dbReturning([row(2)]).db, { threshold: 3 })).toBeNull();
    expect(await evalMcpTokenReuse(dbReturning([row(3)]).db, { threshold: 3 })).not.toBeNull();
  });

  it('passes the window boundary (now - windowHours) to SQL', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-29T12:00:00Z'));
    try {
      const { db, $queryRaw } = dbReturning([row()]);
      await evalMcpTokenReuse(db, { windowHours: 6 });
      const [stmt] = $queryRaw.mock.calls[0] as unknown as [{ values: unknown[] }];
      const bound = stmt.values.find((v) => v instanceof Date) as Date;
      expect(bound.toISOString()).toBe('2026-11-29T06:00:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads only audit data and only the one action', async () => {
    const { db, $queryRaw } = dbReturning([row()]);
    await evalMcpTokenReuse(db, {});
    const [stmt] = $queryRaw.mock.calls[0] as unknown as [{ strings: string[] }];
    const sql = stmt.strings.join(' ');
    expect(sql).toContain('MCP_TOKEN_REUSE_DETECTED');
    expect(sql).not.toMatch(/oauth_tokens|oauth_authorization_codes|token_hash|token_jti|events/);
  });

  it('has a stable dedupe key across ticks and opens a single alert event', async () => {
    const a = await evalMcpTokenReuse(dbReturning([row()]).db, {});
    const b = await evalMcpTokenReuse(dbReturning([row()]).db, {});
    expect(a?.details.dedupeKey).toBe(b?.details.dedupeKey);
    const other = await evalMcpTokenReuse(
      dbReturning([{ ...row(), user_id: '00000000-0000-4000-8000-000000000002' }]).db,
      {},
    );
    expect(other?.details.dedupeKey).not.toBe(a?.details.dedupeKey);

    const open: { severity: string }[] = [];
    const alertEvent = {
      create: vi.fn(async ({ data }: { data: { severity: string } }) => open.push(data)),
      findFirst: vi.fn(async () => (open[0] ? { id: 1n, severity: open[0].severity } : null)),
      update: vi.fn(),
    };
    const tdb = { alertEvent } as unknown as Parameters<typeof applyAlertTransition>[0];
    expect(await applyAlertTransition(tdb, 'rule', a)).toBe('fired');
    expect(await applyAlertTransition(tdb, 'rule', b)).toBe('noop');
    expect(open).toHaveLength(1);
  });

  it('carries no token material: only ids, login and client name', async () => {
    const r = await evalMcpTokenReuse(dbReturning([row()]).db, {});
    expect(JSON.stringify(r?.details)).not.toMatch(/token_hash|tokenHash|refresh|jti|secret/i);
    expect(Object.keys(r?.details ?? {}).sort()).toEqual([
      'clients',
      'count',
      'dedupeKey',
      'distinctClients',
      'distinctUsers',
      'threshold',
      'users',
      'windowHours',
    ]);
  });

  it('renders a counts-only channel description', async () => {
    const r = await evalMcpTokenReuse(dbReturning([row()]).db, {});
    const p = buildAlertPayload(
      { name: 'MCP token reuse detected', ruleType: 'mcp_token_reuse' },
      {
        details: r?.details ?? {},
        firedAt: new Date('2026-11-29T12:00:00Z'),
        severity: 'critical',
      },
    );
    expect(p.description).toContain('1 OAuth token reuse events');
    expect(JSON.stringify(p)).not.toContain('alice');
    expect(JSON.stringify(p)).not.toContain(USER);
  });
});
