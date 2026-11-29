import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * M4 (docs/mcp/REVIEW-db.md): Prisma's idempotency check is name-based, so editing a
 * migration that has already been applied anywhere is silently ignored on upgraded
 * databases while every other test (text guards, `migrate diff`) still passes. This
 * pins the sha256 of every `migration.sql`. A change to an existing directory fails
 * here; a NEW directory must be added to the manifest on purpose, which is visible
 * in the diff:
 *
 *   bun run packages/db/scripts/update-migration-checksums.ts
 */

const DB = join(import.meta.dirname, '..');
const MIGRATIONS = join(DB, 'prisma', 'migrations');
const manifest = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures', 'migration-checksums.json'), 'utf8'),
) as Record<string, string>;

const dirs = readdirSync(MIGRATIONS, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

describe('prisma migration checksums', () => {
  it('lists exactly the directories on disk (no unpinned new one, none deleted)', () => {
    expect(Object.keys(manifest).sort()).toEqual(dirs);
  });

  it.each(dirs)('%s/migration.sql is unchanged since it was pinned', (dir) => {
    const actual = createHash('sha256')
      .update(readFileSync(join(MIGRATIONS, dir, 'migration.sql')))
      .digest('hex');
    expect(
      actual,
      `${dir} was edited after being pinned. Never edit an applied migration: add a new directory ` +
        '(packages/db/AGENTS.md). If this is a brand-new directory, run ' +
        'bun run packages/db/scripts/update-migration-checksums.ts',
    ).toBe(manifest[dir]);
  });
});
