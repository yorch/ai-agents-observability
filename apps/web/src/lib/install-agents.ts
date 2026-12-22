import {
  ADAPTER_AGENT_TYPES,
  type AgentTypeKey,
  agentDisplayName,
} from '@ai-agents-observability/schemas';

/** Where `aiot install` wires the hooks, and whether `aiot import` reads the agent's history. */
const SETUP: Partial<
  Record<AgentTypeKey, { configPath: string; importable: boolean; pathNote?: string }>
> = {
  CLAUDE_CODE: { configPath: '~/.claude/settings.json', importable: true },
  CODEX: {
    configPath: '~/.codex/config.toml',
    importable: true,
    pathNote: '~/.codex/hooks.json instead when the hooks feature is turned on in config.toml',
  },
  COPILOT: { configPath: '~/.copilot/hooks/', importable: false },
  GEMINI_CLI: { configPath: '~/.gemini/settings.json', importable: false },
  OMP: { configPath: '~/.omp/agent/extensions/', importable: true },
  OPENCODE: { configPath: '~/.config/opencode/plugin/', importable: true },
  PI: { configPath: '~/.pi/agent/extensions/', importable: true },
};

export type InstallAgent = {
  configPath: string;
  /** The CLI's `--agent` value. */
  flag: string;
  importable: boolean;
  label: string;
  /** When another file is used instead. */
  pathNote?: string;
};

/**
 * Every agent with a working adapter, in registry order. An adapter that SETUP does
 * not describe fails test/install-agents.test.ts rather than vanishing from the page.
 */
export const INSTALL_AGENTS: InstallAgent[] = ADAPTER_AGENT_TYPES.flatMap((type) => {
  const setup = SETUP[type];
  return setup
    ? [{ ...setup, flag: type.toLowerCase().replaceAll('_', '-'), label: agentDisplayName(type) }]
    : [];
});
