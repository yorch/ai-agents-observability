import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { AGENT_COUNT_WORD, AGENT_NAMES } from '../src/agents';

test('the landing page names the agents of the shared registry', async () => {
  expect(AGENT_NAMES).toContain('Claude Code');
  expect(AGENT_COUNT_WORD).toMatch(/^([A-Z][a-z]+|\d+)$/);
  const page = await readFile(path.join(import.meta.dir, '../src/pages/index.astro'), 'utf8');
  expect(page).toContain('AGENT_NAMES.map');
  // A name typed into the page is a copy that the registry cannot update.
  for (const name of AGENT_NAMES.filter((n) => n.length > 3)) {
    expect(page).not.toContain(`'${name}'`);
  }
});
