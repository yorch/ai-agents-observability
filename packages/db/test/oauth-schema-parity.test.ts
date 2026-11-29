import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Text-only guard (no Postgres) for the `*_mcp_oauth` Prisma migration
 * (docs/mcp/DESIGN.md 2.2). The file is hand-hardened after generation so it is
 * safe on databases that already carry some of these objects; this fails if a
 * regeneration or edit drops a guard, or if schema.prisma gains an OAuth model
 * the migration does not create.
 */

const DB = join(import.meta.dirname, '..');
const dir = readdirSync(join(DB, 'prisma/migrations')).find((d) => d.endsWith('_mcp_oauth'));
const sql = dir ? readFileSync(join(DB, 'prisma/migrations', dir, 'migration.sql'), 'utf8') : '';
const schema = readFileSync(join(DB, 'prisma/schema.prisma'), 'utf8');

const TABLES = [
  'oauth_clients',
  'oauth_authorization_requests',
  'oauth_authorization_codes',
  'oauth_tokens',
  'oauth_consents',
  'oauth_confirmations',
  'audit_log_context',
];

describe('mcp_oauth migration text', () => {
  it('exists and sorts after the init migration', () => {
    expect(dir).toBeDefined();
    expect((dir as string) > '20260814000000_init').toBe(true);
  });

  it('creates every table with IF NOT EXISTS', () => {
    for (const t of TABLES) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS "${t}"`);
    }
    expect(sql.match(/^CREATE TABLE /gm)?.length).toBe(TABLES.length);
  });

  it('matches the @@map tables in schema.prisma', () => {
    const mapped = [...schema.matchAll(/@@map\("((?:oauth_|audit_log_context)[^"]*)"\)/g)].map(
      (m) => m[1],
    );
    expect(new Set(mapped)).toEqual(new Set(TABLES));
  });

  it('guards every index with IF NOT EXISTS', () => {
    const idx = [...sql.matchAll(/^CREATE (?:UNIQUE )?INDEX .*$/gm)].map((m) => m[0]);
    expect(idx.length).toBeGreaterThan(0);
    expect(idx.filter((l) => !l.includes('IF NOT EXISTS'))).toEqual([]);
  });

  it('wraps every foreign key in a pg_constraint-guarded DO block', () => {
    const adds = [...sql.matchAll(/ALTER TABLE "\w+" ADD CONSTRAINT "(\w+)"/g)].map((m) => m[1]);
    expect(adds.length).toBeGreaterThan(0);
    for (const name of adds) {
      const guarded = new RegExp(
        `DO \\$\\$\\s*BEGIN\\s*IF NOT EXISTS \\(SELECT 1 FROM pg_constraint WHERE conname = '${name}'\\) THEN\\s*ALTER TABLE "\\w+" ADD CONSTRAINT "${name}" FOREIGN KEY[^;]*ON UPDATE CASCADE;\\s*END IF;\\s*END \\$\\$;`,
      );
      expect(sql, name).toMatch(guarded);
    }
    expect(sql.match(/DO \$\$/g)?.length).toBe(adds.length);
  });

  it('does not use the new enum values (ADD VALUE inside a transaction)', () => {
    const body = sql.replace(/ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS '[^']+';/g, '');
    expect(body).not.toMatch(/MCP_|PRIVACY_POLICY_CHANGED|ALERT_(RULE|CHANNEL)_CHANGED/);
  });
});
