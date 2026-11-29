import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

// REVIEW-final N4: the production image ships only `dist/`, so the documented kill switch
// must exist as a bundled entry next to dist/index.js. Build it exactly as the Dockerfile
// does and run the documented invocation (`bun dist/disable-client.js <client_id>`).

const APP = join(import.meta.dirname, '..', '..');
const out = mkdtempSync(join(tmpdir(), 'mcp-dist-'));

describe('disable-client bundle', () => {
  afterAll(() => rmSync(out, { force: true, recursive: true }));

  const build = spawnSync(
    'bun',
    ['build', 'scripts/disable-client.ts', '--target', 'bun', '--outdir', out],
    { cwd: APP, encoding: 'utf8' },
  );

  it('builds to dist/disable-client.js', () => {
    expect(build.status, build.stdout + build.stderr).toBe(0);
    expect(existsSync(join(out, 'disable-client.js'))).toBe(true);
  }, 60_000);

  it('runs standalone and prints usage for a missing or malformed client id', () => {
    for (const args of [[], ['not-a-uuid']]) {
      const r = spawnSync('bun', [join(out, 'disable-client.js'), ...args], {
        cwd: out,
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '' },
      });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('usage: bun dist/disable-client.js');
    }
  });
});
