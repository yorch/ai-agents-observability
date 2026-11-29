import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { AuditAction } from '../src/index';

/**
 * Text-only guard (no Postgres) for the `*_grant_denied_audit` Prisma migration
 * (access review F2): a refused self-approval used to be audited as
 * GRANT_REQUESTED. The value is permanent once shipped, so it lives in its own
 * append-only directory, hardened like `*_mcp_oauth`.
 */

const DB = join(import.meta.dirname, '..');
const dir = readdirSync(join(DB, 'prisma/migrations')).find((d) =>
  d.endsWith('_grant_denied_audit'),
);
const sql = dir ? readFileSync(join(DB, 'prisma/migrations', dir, 'migration.sql'), 'utf8') : '';
const schema = readFileSync(join(DB, 'prisma/schema.prisma'), 'utf8');

describe('grant_denied_audit migration text', () => {
  it('exists and sorts after init and mcp_oauth', () => {
    expect(dir).toBeDefined();
    const all = readdirSync(join(DB, 'prisma/migrations'))
      .filter((d) => d !== 'migration_lock.toml')
      .sort();
    expect(all.at(-1)).toBe(dir);
    expect((dir as string) > '20261128000000_mcp_oauth').toBe(true);
  });

  it('adds exactly GRANT_DENIED, guarded by IF NOT EXISTS', () => {
    const stmts = sql
      .split('\n')
      .filter((l) => !l.startsWith('--') && l.trim() !== '')
      .map((l) => l.trim());
    expect(stmts).toEqual([`ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'GRANT_DENIED';`]);
  });

  it('matches schema.prisma, appended last in the enum', () => {
    expect(Object.keys(AuditAction).at(-1)).toBe('GRANT_DENIED');
    expect(schema).toMatch(/ALERT_CHANNEL_CHANGED\n {2}GRANT_DENIED\n\}/);
  });
});
