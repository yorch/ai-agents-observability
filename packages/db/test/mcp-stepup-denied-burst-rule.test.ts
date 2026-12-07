import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { createClient } from '../src/index';
import { applySqlMigrations } from '../src/sql-migrate';

const SQL = readFileSync(
  join(import.meta.dirname, '../sql/migrations/0006_mcp_stepup_denied_burst_rule.sql'),
  'utf8',
);

describe('0006_mcp_stepup_denied_burst_rule.sql (text guard)', () => {
  it('seeds an enabled rule idempotently without clobbering existing rows', () => {
    expect(SQL).toMatch(/WHERE NOT EXISTS/);
    expect(SQL).toContain("'mcp_stepup_denied_burst'");
    expect(SQL).toContain('"threshold": 3');
    expect(SQL).toContain('"windowMinutes": 15');
    expect(SQL).toMatch(/,\s*true,\s*\d+\s*$/m);
    expect(SQL).not.toMatch(/^\s*(UPDATE|DELETE)\b/im);
  });
});

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

describe.skipIf(!RUN_DB_TESTS)('mcp_stepup_denied_burst seed (real Postgres)', () => {
  it('exists once, enabled; re-running the seed SQL neither duplicates nor resets it', async () => {
    const db = createClient(DATABASE_URL as string);
    try {
      await applySqlMigrations(db);
      const before = await db.alertRule.findMany({
        where: { ruleType: 'mcp_stepup_denied_burst' },
      });
      expect(before).toHaveLength(1);
      expect(before[0]?.enabled).toBe(true);
      expect(before[0]?.params).toEqual({ threshold: 3, windowMinutes: 15 });
      const id = before[0]?.id as string;

      await db.alertRule.update({ data: { params: { threshold: 9 } }, where: { id } });
      await db.$executeRawUnsafe(SQL);
      const after = await db.alertRule.findMany({ where: { ruleType: 'mcp_stepup_denied_burst' } });
      expect(after).toHaveLength(1);
      expect(after[0]?.params).toEqual({ threshold: 9 });

      await db.alertRule.update({
        data: { params: { threshold: 3, windowMinutes: 15 } },
        where: { id },
      });
    } finally {
      await db.$disconnect();
    }
  });
});
