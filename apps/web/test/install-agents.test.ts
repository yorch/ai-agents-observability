import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ADAPTER_AGENT_TYPES } from '@ai-agents-observability/schemas';
import { describe, expect, it } from 'vitest';
import { INSTALL_AGENTS } from '../src/lib/install-agents';

// The hook is a separate binary the web app cannot import, so read its source.
const hook = (path: string) =>
  readFileSync(join(import.meta.dirname, '../../hook/src', path), 'utf8');

describe('install page agents', () => {
  it('describes every agent that has an adapter', () => {
    expect(INSTALL_AGENTS).toHaveLength(ADAPTER_AGENT_TYPES.length);
  });

  it('offers import for exactly the agents the CLI imports', () => {
    const list = /IMPORT_AGENTS = \[([^\]]+)\]/.exec(hook('lib/import-source.ts'))?.[1] ?? '';
    const cli = [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(cli.length).toBeGreaterThan(0);
    expect(
      INSTALL_AGENTS.filter((a) => a.importable)
        .map((a) => a.flag)
        .sort(),
    ).toEqual(cli.sort());
  });

  it('uses the CLI spelling of each agent', () => {
    const adapters = hook('adapters/index.ts');
    for (const { flag } of INSTALL_AGENTS) {
      expect(adapters).toMatch(new RegExp(`(?:'${flag}'|\\b${flag}):`));
    }
  });

  it('names the Codex file that install writes by default', () => {
    // The adapter wires `notify` in config.toml unless the hooks feature is on.
    const codex = INSTALL_AGENTS.find((a) => a.flag === 'codex');
    expect(codex?.configPath).toBe('~/.codex/config.toml');
    expect(codex?.pathNote).toContain('hooks.json');
  });
});
