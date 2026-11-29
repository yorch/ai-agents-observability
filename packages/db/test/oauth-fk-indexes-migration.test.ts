import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Text-only guard (no Postgres) for the `*_oauth_fk_indexes` Prisma migration
 * (docs/mcp/REVIEW-db.md B1/M5): FK-column indexes on the OAuth tables, hardened
 * with IF NOT EXISTS and a SESSION-level lock_timeout (not SET LOCAL: Prisma does not run a
 * directory as one transaction, so SET LOCAL is a no-op there) so an upgrade fails fast.
 */

const DB = join(import.meta.dirname, '..');
const dir = readdirSync(join(DB, 'prisma/migrations')).find((d) => d.endsWith('_oauth_fk_indexes'));
const sql = dir ? readFileSync(join(DB, 'prisma/migrations', dir, 'migration.sql'), 'utf8') : '';
const schema = readFileSync(join(DB, 'prisma/schema.prisma'), 'utf8');

const statements = sql
  .split('\n')
  .filter((l) => !l.startsWith('--') && l.trim() !== '')
  .map((l) => l.trim());

describe('oauth_fk_indexes migration text', () => {
  it('exists and sorts after grant_denied_audit', () => {
    expect(dir).toBeDefined();
    expect((dir as string) > '20261129000000_grant_denied_audit').toBe(true);
  });

  it('sets a session-level lock_timeout and statement_timeout first, and resets them last', () => {
    expect(statements[0]).toMatch(/^SET lock_timeout = '\d+s';$/);
    expect(statements[1]).toMatch(/^SET statement_timeout = /);
    expect(statements.join('\n')).not.toMatch(/SET LOCAL/);
    expect(statements.slice(-2)).toEqual(['RESET lock_timeout;', 'RESET statement_timeout;']);
  });

  it('only creates indexes, each guarded with IF NOT EXISTS', () => {
    const rest = statements.slice(2, -2);
    expect(rest.length).toBe(6);
    for (const l of rest) {
      expect(l).toMatch(/^CREATE INDEX IF NOT EXISTS "\w+" ON "\w+"\("\w+"\);$/);
    }
  });

  it('every client_id foreign key of the OAuth tables is indexed in schema.prisma', () => {
    for (const model of [
      'OAuthAuthorizationRequest',
      'OAuthAuthorizationCode',
      'OAuthToken',
      'OAuthConsent',
      'OAuthConfirmation',
    ]) {
      const block = schema.match(new RegExp(`model ${model} \\{[\\s\\S]*?\\n\\}`))?.[0] ?? '';
      expect(block, model).toMatch(/@@index\(\[clientId\]\)/);
    }
  });
});
