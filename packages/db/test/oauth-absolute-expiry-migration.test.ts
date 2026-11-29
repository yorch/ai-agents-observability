import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/** Text-only guard for `*_oauth_token_absolute_expiry` (REVIEW-final N1, N3). */

const DB = join(import.meta.dirname, '..');
const dir = readdirSync(join(DB, 'prisma/migrations')).find((d) =>
  d.endsWith('_oauth_token_absolute_expiry'),
);
const sql = dir ? readFileSync(join(DB, 'prisma/migrations', dir, 'migration.sql'), 'utf8') : '';
const schema = readFileSync(join(DB, 'prisma/schema.prisma'), 'utf8');
const statements = sql
  .split('\n')
  .filter((l) => !l.startsWith('--') && l.trim() !== '')
  .map((l) => l.trim());

describe('oauth_token_absolute_expiry migration text', () => {
  it('sorts after fk_indexes', () => {
    expect((dir as string) > '20261130000000_oauth_fk_indexes').toBe(true);
  });

  it('uses session-level timeouts (SET LOCAL is a no-op outside a transaction block)', () => {
    expect(statements.join('\n')).not.toMatch(/SET LOCAL/);
    expect(statements[0]).toMatch(/^SET lock_timeout = '\d+s';$/);
    expect(statements.slice(-2)).toEqual(['RESET lock_timeout;', 'RESET statement_timeout;']);
  });

  it('is idempotent and ends NOT NULL', () => {
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS "absolute_expires_at"/);
    expect(sql).toMatch(/WHERE "absolute_expires_at" IS NULL/);
    expect(sql).toMatch(/SET NOT NULL/);
  });

  it('matches schema.prisma', () => {
    expect(schema).toMatch(/absoluteExpiresAt\s+DateTime\s+@map\("absolute_expires_at"\)/);
  });
});
