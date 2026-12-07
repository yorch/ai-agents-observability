import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { AuditAction } from '../src/index';

/**
 * Text-only guard (no Postgres) for the `*_profile_updated_audit` Prisma migration:
 * an own-profile change is audited as PROFILE_UPDATED (fields only, in the same transaction). One idempotent
 * `ADD VALUE IF NOT EXISTS` and nothing else (a directory is not atomic).
 */

const DB = join(import.meta.dirname, '..');
const dir = readdirSync(join(DB, 'prisma/migrations')).find((d) =>
  d.endsWith('_profile_updated_audit'),
);
const sql = dir ? readFileSync(join(DB, 'prisma/migrations', dir, 'migration.sql'), 'utf8') : '';
const schema = readFileSync(join(DB, 'prisma/schema.prisma'), 'utf8');

describe('profile_updated_audit migration text', () => {
  it('exists and sorts after the step-up-denied directory', () => {
    expect(dir).toBeDefined();
    expect((dir as string) > '20261202000000_stepup_denied_audit').toBe(true);
  });

  it('adds exactly PROFILE_UPDATED, guarded by IF NOT EXISTS', () => {
    const stmts = sql
      .split('\n')
      .filter((l) => !l.startsWith('--') && l.trim() !== '')
      .map((l) => l.trim());
    expect(stmts).toEqual([`ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'PROFILE_UPDATED';`]);
  });

  it('matches schema.prisma, appended last in the enum', () => {
    expect(Object.keys(AuditAction).at(-1)).toBe('PROFILE_UPDATED');
    expect(schema).toMatch(/MCP_STEPUP_DENIED\n {2}PROFILE_UPDATED\n\}/);
  });
});
