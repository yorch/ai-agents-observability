import { existsSync } from 'node:fs';
import { join } from 'node:path';

import {
  dirExists,
  homeDir,
  ownedPluginState,
  PLUGIN_FILE_NAME,
  removeOwnedPlugin,
  writeOwnedPlugin,
} from '../lib/config-wire';

import type { HookAdapter, RemoveOutcome } from './index';
import { createPiFamilyAdapter, renderExtensionSnippet } from './pi-family';

// OMP (oh-my-pi) adapter (P12-008). OMP is a fork of Pi that went the opposite
// direction — subagents, plan mode, LSP/DAP, a Rust core with a TypeScript
// extension layer — but its extensions are Pi's: ES modules receiving an API
// object, not stdin JSON. They are auto-loaded from `<config>/agent/extensions/`; a
// module directly under `agent/hooks/` is not loaded at all (checked against 19.8).
// So it shares Pi's implementation (pi-family.ts) and differs only in where things
// live.
//
// Three OMP-specific traps, all handled here:
//
//   1. Session ids are 16-char hex, NOT UUIDs → P12-002 normalization is
//      mandatory (createPiFamilyAdapter applies it).
//   2. Session files open with a fixed 256-byte title slot before the header, so
//      a naive JSONL reader chokes on the first "line". `safeJsonObject` in
//      pi-family retries from the first `{`, and ingest's transcript indexer does
//      the same.
//   3. The config root is UNRESOLVED: the repo docs say `~/.omp/`, while
//      `omp.sh/docs` (which blocks our fetcher) and several third-party writeups
//      say `~/.oh-omp/`. Both are probed, preferring whichever actually holds a
//      `sessions/` directory. Once verified against a real installation, collapse
//      this to the true one and record which it was.
//
// Sessions are `~/.omp/agent/sessions/<scope>-<project>-<sha256(cwd)>/<ts>_<id>.jsonl`
// — single file per session with per-message usage and cost, so transcript upload
// works on day one, exactly as for Pi.

const OMP_HOME_CANDIDATES = ['.omp', '.oh-omp'];

/**
 * Every plausible sessions root. Both documented config roots are probed (the
 * scan merges candidates and picks by mtime, so order does not matter), and an
 * `OMP_HOME` override is accepted whether it names the config root or the
 * sessions directory itself — a natural misreading that would otherwise find
 * nothing, silently.
 */
let rootsMemo: { key: string; roots: string[] } | null = null;

function sessionRoots(): string[] {
  // Called from both the usage fallback and transcriptTarget in one invocation;
  // the probe is cheap but there is no reason to run it twice.
  const key = process.env.OMP_HOME ?? '';
  if (rootsMemo?.key === key) {
    return rootsMemo.roots;
  }
  const roots = resolveSessionRoots();
  rootsMemo = { key, roots };
  return roots;
}

function resolveSessionRoots(): string[] {
  const override = process.env.OMP_HOME;
  const homes = override ? [override] : OMP_HOME_CANDIDATES.map((name) => join(homeDir(), name));
  const roots = homes.flatMap((home) => [join(home, 'agent', 'sessions'), home]);
  const existing = roots.filter((root) => existsSync(root));
  return existing.length > 0 ? existing : roots;
}

function renderSnippet(bin: string): string {
  return renderExtensionSnippet({
    agentArg: 'omp',
    bin,
    footer: [
      '',
      '// Alternative, if you already run the third-party `omp-hooks` plugin: it makes',
      '// OMP execute Claude Code-style settings.json command hooks, so you can wire',
      `// "${bin} hook <kind> --agent omp" there instead. We ship the native module`,
      '// because it needs no third-party package to keep working.',
    ],
    header: '// ~/.omp/agent/extensions/aiot-telemetry.ts   (or ~/.oh-omp/agent/extensions/)',
    paramName: 'omp',
  });
}

// ── Auto-wire: detect / apply / remove ────────────────────────────────────────

function ompHomes(): string[] {
  return process.env.OMP_HOME
    ? [process.env.OMP_HOME]
    : OMP_HOME_CANDIDATES.map((name) => join(homeDir(), name));
}

/**
 * The config root to wire: the one omp keeps sessions in, else the first that exists. A
 * bare `~/.omp` proves nothing: earlier versions created it on a `~/.oh-omp` machine.
 */
function ompHome(): string {
  const homes = ompHomes();
  return (
    homes.find((home) => dirExists(join(home, 'agent', 'sessions'))) ??
    homes.find((home) => dirExists(home)) ??
    (homes[0] as string)
  );
}

function ompPluginFile(): string {
  return join(ompHome(), 'agent', 'extensions', PLUGIN_FILE_NAME);
}

/**
 * Where earlier versions wrote the module (`agent/hooks/`, where omp never loaded it,
 * and always under `~/.omp`), plus the current places under the other config root.
 */
function ompLegacyFiles(): string[] {
  return ompHomes()
    .flatMap((home) =>
      ['extensions', 'hooks'].flatMap((dir) => [
        join(home, 'agent', dir, 'telemetry.ts'),
        join(home, 'agent', dir, PLUGIN_FILE_NAME),
      ]),
    )
    .filter((file) => file !== ompPluginFile());
}

function detectOmp(): boolean {
  return dirExists(ompHome());
}

function applyOmp(bin: string): string | null {
  const pluginFile = ompPluginFile();
  try {
    writeOwnedPlugin(pluginFile, renderSnippet(bin), ompLegacyFiles());
    return `wrote ${pluginFile}`;
  } catch (err) {
    process.stderr.write(`Error wiring omp: ${(err as Error).message}\n`);
    return null;
  }
}

function removeOmp(): RemoveOutcome {
  const pluginFile = ompPluginFile();
  try {
    return removeOwnedPlugin(pluginFile, ompLegacyFiles()) ? 'removed' : 'unchanged';
  } catch (err) {
    process.stderr.write(`Error removing omp extension: ${(err as Error).message}\n`);
    return 'failed';
  }
}

export const ompAdapter: HookAdapter = createPiFamilyAdapter({
  agentType: 'OMP',
  install: {
    agentName: 'omp (oh-my-pi)',
    apply: applyOmp,
    detect: detectOmp,
    remove: removeOmp,
    renderSnippet,
    settingsHint: 'Add an OMP extension (~/.omp/agent/extensions/aiot-telemetry.ts):',
    wiring: () => ownedPluginState(ompPluginFile(), renderSnippet, ompLegacyFiles()),
  },
  sessionRoots,
});
