import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { AuditAction } from '../src/index';

/**
 * Text-only guard (no Postgres) for the `*_stepup_denied_audit` Prisma migration:
 * a denied tier-2 step-up approval is audited as MCP_STEPUP_DENIED. One idempotent
 * `ADD VALUE IF NOT EXISTS` and nothing else (a directory is not atomic).
 */

const DB = join(import.meta.dirname, '..');
const dir = readdirSync(join(DB, 'prisma/migrations')).find((d) =>
  d.endsWith('_stepup_denied_audit'),
);
const sql = dir ? readFileSync(join(DB, 'prisma/migrations', dir, 'migration.sql'), 'utf8') : '';
const schema = readFileSync(join(DB, 'prisma/schema.prisma'), 'utf8');

describe('stepup_denied_audit migration text', () => {
  it('exists and sorts after every earlier MCP directory', () => {
    expect(dir).toBeDefined();
    expect((dir as string) > '20261201000000_oauth_token_absolute_expiry').toBe(true);
  });

  it('adds exactly MCP_STEPUP_DENIED, guarded by IF NOT EXISTS', () => {
    const stmts = sql
      .split('\n')
      .filter((l) => !l.startsWith('--') && l.trim() !== '')
      .map((l) => l.trim());
    expect(stmts).toEqual([
      `ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'MCP_STEPUP_DENIED';`,
    ]);
  });

  it('matches schema.prisma, appended right after GRANT_DENIED', () => {
    const keys = Object.keys(AuditAction);
    expect(keys[keys.indexOf('GRANT_DENIED') + 1]).toBe('MCP_STEPUP_DENIED');
    expect(schema).toMatch(/GRANT_DENIED\n {2}MCP_STEPUP_DENIED\n/);
  });
});
