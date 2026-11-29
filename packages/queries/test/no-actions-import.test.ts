import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * The read package must never reach the write package (M07 / design E5). MCP
 * read tools import `packages/queries`; if it could import
 * `packages/actions`, `registerProjections` (insert-on-render) would be one
 * import away from a read tool. The dependency runs actions -> queries only.
 */
const SRC = join(import.meta.dirname, '../src');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    return statSync(full).isDirectory() ? walk(full) : /\.tsx?$/.test(full) ? [full] : [];
  });
}

describe('packages/queries does not import packages/actions', () => {
  const files = walk(SRC);

  it('scans a non-trivial source tree (not vacuous)', () => {
    expect(files.length).toBeGreaterThan(10);
    expect(files.some((f) => f.endsWith('projection-queries.ts'))).toBe(true);
  });

  it('has no import of @ai-agents-observability/actions or ../actions', () => {
    const offenders = files.filter((f) =>
      /(?:from|import)\s*\(?\s*['"](?:@ai-agents-observability\/actions|(?:\.\.?\/)+(?:packages\/)?actions)[^'"]*['"]/.test(
        readFileSync(f, 'utf8'),
      ),
    );
    expect(offenders).toEqual([]);
  });
});
