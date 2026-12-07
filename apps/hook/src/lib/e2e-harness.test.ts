import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sweepStaleBinDirs } from './e2e-harness';

// Runs against a scratch root of our own, never the real tmpdir, so it cannot
// touch another run's aiot-bin-* directories.
function setup(): string {
  return mkdtempSync(join(tmpdir(), 'e2e-harness-test-'));
}

function ageDir(path: string, ageMs: number, now: number): void {
  const t = new Date(now - ageMs);
  utimesSync(path, t, t);
}

describe('sweepStaleBinDirs', () => {
  test('removes old aiot-bin-* dirs and keeps fresh ones', () => {
    const root = setup();
    try {
      const now = Date.now();
      const hour = 60 * 60 * 1000;
      const old = join(root, 'aiot-bin-old');
      const fresh = join(root, 'aiot-bin-fresh');
      mkdirSync(old);
      mkdirSync(fresh);
      writeFileSync(join(old, 'aiot-runtime'), 'x');
      ageDir(old, 2 * hour, now);
      ageDir(fresh, 5 * 60 * 1000, now);

      const removed = sweepStaleBinDirs(root, hour, now);

      expect(removed).toBe(1);
      expect(existsSync(old)).toBe(false);
      expect(existsSync(fresh)).toBe(true);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  test('ignores entries whose names do not match, even when old', () => {
    const root = setup();
    try {
      const now = Date.now();
      const hour = 60 * 60 * 1000;
      const otherDir = join(root, 'aiot-e2e-keep');
      const otherFile = join(root, 'aiot-bin-file');
      mkdirSync(otherDir);
      writeFileSync(otherFile, 'not a dir');
      ageDir(otherDir, 10 * hour, now);
      ageDir(otherFile, 10 * hour, now);

      const removed = sweepStaleBinDirs(root, hour, now);

      expect(removed).toBe(0);
      expect(existsSync(otherDir)).toBe(true);
      expect(existsSync(otherFile)).toBe(true);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  test('never throws, including for a root that does not exist', () => {
    const missing = join(tmpdir(), `e2e-harness-missing-${crypto.randomUUID()}`);
    expect(() => sweepStaleBinDirs(missing, 1, Date.now())).not.toThrow();
    expect(sweepStaleBinDirs(missing, 1, Date.now())).toBe(0);
  });
});
