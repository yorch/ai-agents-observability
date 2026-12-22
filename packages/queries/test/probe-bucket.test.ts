import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('probeBucket', () => {
  // In a bun process, as in production: vitest runs on Node, whose timeout signals never had the
  // fault this guards against.
  it('gives up on a store that accepts the connection and never answers', () => {
    const r = spawnSync('bun', [join(import.meta.dirname, 'fixtures/probe-silent-store.ts')], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(r.stdout).toBe('rejected: The object store did not answer within 300 ms');
  }, 20_000);
});
