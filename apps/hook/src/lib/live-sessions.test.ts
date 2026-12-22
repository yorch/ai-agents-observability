import { afterEach, beforeEach, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { liveSince, noteLiveSession } from './live-sessions';

const ID = '3f8c2a1e-9d47-4b6a-8c25-1e7f0a9b4d63';
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'live-sessions-'));
  process.env.AIOT_HOME = home;
});
afterEach(() => {
  delete process.env.AIOT_HOME;
  rmSync(home, { force: true, recursive: true });
});

it('keeps the first moment, per agent and session', () => {
  expect(liveSince('CODEX', ID)).toBeNull();
  noteLiveSession('CODEX', ID, 1_000);
  noteLiveSession('CODEX', ID, 9_000);
  expect(liveSince('CODEX', ID)).toBe('1970-01-01T00:00:01.000Z');
  expect(liveSince('PI', ID)).toBeNull();
});

it('never throws when the note cannot be written', () => {
  process.env.AIOT_HOME = join(home, 'file');
  writeFileSync(process.env.AIOT_HOME, '');
  expect(() => noteLiveSession('PI', ID, 1)).not.toThrow();
});
