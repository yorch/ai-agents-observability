// Regenerates test/fixtures/migration-checksums.json: the pinned sha256 of every
// prisma/migrations/*/migration.sql (docs/mcp/REVIEW-db.md M4).
//
//   bun run packages/db/scripts/update-migration-checksums.ts
//
// Run it when you ADD a migration directory. If this changes the hash of a directory
// that was already in the manifest, you edited an applied migration: stop, revert it,
// and put the change in a new directory instead (packages/db/AGENTS.md).

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DB_DIR = join(import.meta.dirname, '..');
const MIGRATIONS_DIR = join(DB_DIR, 'prisma', 'migrations');
export const MANIFEST_PATH = join(DB_DIR, 'test', 'fixtures', 'migration-checksums.json');

export function computeChecksums(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const dir of readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()) {
    const bytes = readFileSync(join(MIGRATIONS_DIR, dir, 'migration.sql'));
    out[dir] = createHash('sha256').update(bytes).digest('hex');
  }
  return out;
}

if (import.meta.main) {
  writeFileSync(MANIFEST_PATH, `${JSON.stringify(computeChecksums(), null, 2)}\n`);
  console.log(`wrote ${MANIFEST_PATH}`);
}
