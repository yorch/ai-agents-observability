import { afterEach, beforeEach, expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { pruneStaleCursors } from './state-sweep';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sweep-'));
});
afterEach(() => rmSync(dir, { force: true, recursive: true }));

it('deletes only cursors older than the limit', () => {
  for (const [name, days] of [
    ['old.json', 20],
    ['new.json', 1],
    ['old.txt', 20],
  ] as const) {
    writeFileSync(join(dir, name), '{}');
    const at = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    utimesSync(join(dir, name), at, at);
  }
  pruneStaleCursors(dir, 30);
  expect(readdirSync(dir)).toHaveLength(3);
  pruneStaleCursors(dir);
  expect(readdirSync(dir).sort()).toEqual(['new.json', 'old.txt']);
  pruneStaleCursors(join(dir, 'missing')); // never throws
});
