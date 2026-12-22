import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runStatus } from '../commands/status';
import type { AdapterInstallConfig } from './index';
import { ADAPTERS } from './index';

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Get an adapter's install config, throwing if the adapter is missing (test-only). */
function cfgFor(key: string): AdapterInstallConfig {
  const adapter = ADAPTERS[key];
  if (!adapter) {
    throw new Error(`Adapter ${key} not found in ADAPTERS`);
  }
  return adapter.installConfig();
}

let tmpHome: string;
let origHome: string | undefined;

beforeEach(() => {
  tmpHome = mkdtempSync(join(tmpdir(), 'aiot-autowire-test-'));
  origHome = process.env.HOME;
  process.env.HOME = tmpHome;
});

afterEach(() => {
  if (origHome !== undefined) {
    process.env.HOME = origHome;
  } else {
    delete process.env.HOME;
  }
  rmSync(tmpHome, { force: true, recursive: true });
});

const BIN = '/usr/local/bin/aiot';

/** Create a directory under the temp home. */
function mkdir(path: string): void {
  mkdirSync(join(tmpHome, path), { recursive: true });
}

/** Write a file under the temp home. */
function writeFile(relPath: string, content: string): void {
  const fullPath = join(tmpHome, relPath);
  mkdirSync(join(fullPath, '..'), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
}

/** Read a JSON file under the temp home, or null if absent. */
function readJson(relPath: string): unknown {
  const fullPath = join(tmpHome, relPath);
  if (!existsSync(fullPath)) {
    return null;
  }
  return JSON.parse(readFileSync(fullPath, 'utf8'));
}

/** Check if a file exists under the temp home. */
function exists(relPath: string): boolean {
  return existsSync(join(tmpHome, relPath));
}

// ── Claude Code ───────────────────────────────────────────────────────────────

describe('claude-code auto-wire', () => {
  const cfg = () => cfgFor('claude-code');

  it('detects when ~/.claude exists', () => {
    expect(cfg().detect?.()).toBe(false);
    mkdir('.claude');
    expect(cfg().detect?.()).toBe(true);
  });

  it('writes hooks into settings.json', () => {
    mkdir('.claude');
    const result = cfg().apply?.(BIN);
    expect(result).toBeTruthy();
    const settings = readJson('.claude/settings.json') as {
      hooks: Record<string, { hooks: { command: string; args: string[]; type: string }[] }[]>;
    };
    expect(settings.hooks).toBeDefined();
    // Should have entries for multiple hook kinds
    expect(Object.keys(settings.hooks).length).toBeGreaterThan(0);
    // Each event group should have at least one entry referencing our binary
    for (const entries of Object.values(settings.hooks)) {
      const commands = entries.flatMap((e) => e.hooks.map((h) => h.command));
      expect(commands).toContain(BIN);
    }
  });

  it('preserves existing user hooks', () => {
    mkdir('.claude');
    writeFile(
      '.claude/settings.json',
      JSON.stringify({
        hooks: {
          PreToolUse: [{ command: 'my-tool', type: 'command' }],
        },
        theme: 'dark',
      }),
    );
    cfg().apply?.(BIN);
    const settings = readJson('.claude/settings.json') as {
      hooks: Record<string, unknown[]>;
      theme: string;
    };
    // User's PreToolUse hook should still be there
    expect(settings.hooks.PreToolUse).toContainEqual({ command: 'my-tool', type: 'command' });
    // User's theme should be preserved
    expect(settings.theme).toBe('dark');
  });

  it('creates a backup before first modification', () => {
    mkdir('.claude');
    writeFile('.claude/settings.json', JSON.stringify({ theme: 'dark' }));
    cfg().apply?.(BIN);
    expect(exists('.claude/settings.json.aiot-backup')).toBe(true);
    const backup = readJson('.claude/settings.json.aiot-backup') as { theme: string };
    expect(backup.theme).toBe('dark');
  });

  it('does not overwrite an existing backup', () => {
    mkdir('.claude');
    writeFile('.claude/settings.json', JSON.stringify({ theme: 'dark' }));
    cfg().apply?.(BIN);
    // Modify and apply again
    writeFile('.claude/settings.json', JSON.stringify({ theme: 'light' }));
    cfg().apply?.(BIN);
    // Backup should still have the original content
    const backup = readJson('.claude/settings.json.aiot-backup') as { theme: string };
    expect(backup.theme).toBe('dark');
  });

  it('is idempotent — applying twice does not duplicate entries', () => {
    mkdir('.claude');
    cfg().apply?.(BIN);
    cfg().apply?.(BIN);
    const settings = readJson('.claude/settings.json') as {
      hooks: Record<string, { hooks: { command: string }[] }[]>;
    };
    for (const [, entries] of Object.entries(settings.hooks)) {
      // Each event should have exactly one aiot entry (nested in hooks[].command)
      const aiotCommands = entries.flatMap((e) =>
        e.hooks.filter((h) => h.command === BIN).map((h) => h.command),
      );
      expect(aiotCommands).toHaveLength(1);
    }
  });

  it('removes only aiot entries on uninstall', () => {
    mkdir('.claude');
    writeFile(
      '.claude/settings.json',
      JSON.stringify({
        hooks: {
          PreToolUse: [{ command: 'my-tool', type: 'command' }],
        },
      }),
    );
    cfg().apply?.(BIN);
    cfg().remove?.();
    const settings = readJson('.claude/settings.json') as {
      hooks: Record<string, unknown[]>;
    };
    // User's hook should remain
    expect(settings.hooks.PreToolUse).toContainEqual({ command: 'my-tool', type: 'command' });
    // No aiot entries should remain
    for (const entries of Object.values(settings.hooks)) {
      for (const entry of entries) {
        const e = entry as { command?: string };
        expect(e.command).not.toBe(BIN);
      }
    }
  });

  it('handles missing settings.json gracefully on remove', () => {
    mkdir('.claude');
    expect(cfg().remove?.()).toBe('unchanged');
  });
});

// ── Gemini CLI ────────────────────────────────────────────────────────────────

describe('gemini-cli auto-wire', () => {
  const cfg = () => cfgFor('gemini-cli');

  it('detects when ~/.gemini exists', () => {
    expect(cfg().detect?.()).toBe(false);
    mkdir('.gemini');
    expect(cfg().detect?.()).toBe(true);
  });

  it('writes hooks into settings.json', () => {
    mkdir('.gemini');
    const result = cfg().apply?.(BIN);
    expect(result).toBeTruthy();
    const settings = readJson('.gemini/settings.json');
    expect(settings).toBeDefined();
  });

  it('preserves existing user hooks', () => {
    mkdir('.gemini');
    writeFile(
      '.gemini/settings.json',
      JSON.stringify({
        hooks: {
          PreToolUse: [{ command: 'my-tool', type: 'command' }],
        },
      }),
    );
    cfg().apply?.(BIN);
    const settings = readJson('.gemini/settings.json') as {
      hooks: Record<string, unknown[]>;
    };
    expect(settings.hooks.PreToolUse).toContainEqual({ command: 'my-tool', type: 'command' });
  });

  it('is idempotent', () => {
    mkdir('.gemini');
    cfg().apply?.(BIN);
    cfg().apply?.(BIN);
    const settings = readJson('.gemini/settings.json') as {
      hooks: Record<string, { hooks: { command: string; name: string }[] }[]>;
    };
    for (const entries of Object.values(settings.hooks)) {
      // Each event should have exactly one aiot entry (nested, identified by name prefix)
      const aiotNames = entries.flatMap((e) =>
        e.hooks.filter((h) => h.name.startsWith('aiot-')).map((h) => h.name),
      );
      expect(aiotNames).toHaveLength(1);
    }
  });

  it('removes only aiot entries', () => {
    mkdir('.gemini');
    writeFile(
      '.gemini/settings.json',
      JSON.stringify({
        hooks: {
          PreToolUse: [{ command: 'my-tool', type: 'command' }],
        },
      }),
    );
    cfg().apply?.(BIN);
    cfg().remove?.();
    const settings = readJson('.gemini/settings.json') as {
      hooks: Record<string, unknown[]>;
    };
    expect(settings.hooks.PreToolUse).toContainEqual({ command: 'my-tool', type: 'command' });
  });
});

// ── Copilot ───────────────────────────────────────────────────────────────────

describe('copilot auto-wire', () => {
  const cfg = () => cfgFor('copilot');

  it('detects when ~/.copilot exists', () => {
    expect(cfg().detect?.()).toBe(false);
    mkdir('.copilot');
    expect(cfg().detect?.()).toBe(true);
  });

  it('writes a dedicated hook file', () => {
    mkdir('.copilot');
    const result = cfg().apply?.(BIN);
    expect(result).toBeTruthy();
    expect(exists('.copilot/hooks/aiot.json')).toBe(true);
    const data = readJson('.copilot/hooks/aiot.json') as {
      hooks: Record<string, unknown[]>;
      version: number;
    };
    expect(data.version).toBe(1);
    expect(data.hooks).toBeDefined();
  });

  it('removes the hook file on uninstall', () => {
    mkdir('.copilot');
    cfg().apply?.(BIN);
    expect(exists('.copilot/hooks/aiot.json')).toBe(true);
    cfg().remove?.();
    expect(exists('.copilot/hooks/aiot.json')).toBe(false);
  });
});

// ── Pi ────────────────────────────────────────────────────────────────────────

describe('pi auto-wire', () => {
  const cfg = () => cfgFor('pi');

  it('detects when ~/.pi exists', () => {
    expect(cfg().detect?.()).toBe(false);
    mkdir('.pi');
    expect(cfg().detect?.()).toBe(true);
  });

  it('writes a TypeScript extension file', () => {
    mkdir('.pi/agent/extensions');
    const result = cfg().apply?.(BIN);
    expect(result).toBeTruthy();
    expect(exists('.pi/agent/extensions/aiot-telemetry.ts')).toBe(true);
  });

  it('removes the extension file on uninstall', () => {
    mkdir('.pi/agent/extensions');
    cfg().apply?.(BIN);
    expect(exists('.pi/agent/extensions/aiot-telemetry.ts')).toBe(true);
    cfg().remove?.();
    expect(exists('.pi/agent/extensions/aiot-telemetry.ts')).toBe(false);
  });
});

// ── OMP ───────────────────────────────────────────────────────────────────────

describe('omp auto-wire', () => {
  const cfg = () => cfgFor('omp');

  it('detects when ~/.omp exists', () => {
    expect(cfg().detect?.()).toBe(false);
    mkdir('.omp');
    expect(cfg().detect?.()).toBe(true);
  });

  it('detects when ~/.oh-omp exists', () => {
    expect(cfg().detect?.()).toBe(false);
    mkdir('.oh-omp');
    expect(cfg().detect?.()).toBe(true);
  });

  it('writes a TypeScript hook module', () => {
    mkdir('.omp/agent/extensions');
    const result = cfg().apply?.(BIN);
    expect(result).toBeTruthy();
    expect(exists('.omp/agent/extensions/aiot-telemetry.ts')).toBe(true);
  });

  it('removes the hook module on uninstall', () => {
    mkdir('.omp/agent/extensions');
    cfg().apply?.(BIN);
    expect(exists('.omp/agent/extensions/aiot-telemetry.ts')).toBe(true);
    cfg().remove?.();
    expect(exists('.omp/agent/extensions/aiot-telemetry.ts')).toBe(false);
  });
});

describe('omp config root and old module', () => {
  const cfg = () => cfgFor('omp');
  const FILE = 'agent/extensions/aiot-telemetry.ts';
  const OLD = '.omp/agent/hooks/telemetry.ts';
  /** What earlier versions rendered, as far as ownership goes. */
  const RELEASED =
    "// ~/.omp/agent/hooks/telemetry.ts   (or .omp/hooks/)\nspawn(b, ['hook', kind, '--agent', 'omp'], {});\n";

  it('wires ~/.oh-omp when that is the only config root', () => {
    mkdir('.oh-omp');
    cfg().apply?.(BIN);
    expect(exists(`.oh-omp/${FILE}`)).toBe(true);
    expect(exists('.omp')).toBe(false);
  });

  it('is not fooled by the ~/.omp an earlier install created beside ~/.oh-omp', () => {
    mkdir('.oh-omp/agent/sessions');
    writeFile(OLD, RELEASED);
    cfg().apply?.(BIN);
    expect(exists(`.oh-omp/${FILE}`)).toBe(true);
    expect(exists(`.omp/${FILE}`)).toBe(false);
    expect(exists(OLD)).toBe(false);
  });

  it('uninstall finds our module under either root, and leaves a foreign one', () => {
    mkdir('.omp');
    cfg().apply?.(BIN);
    mkdir('.oh-omp/agent/sessions'); // the root changed after the install
    writeFile(OLD, 'export default () => {}; // mine');
    expect(cfg().remove?.()).toBe('removed');
    expect(exists(`.omp/${FILE}`)).toBe(false);
    expect(exists(OLD)).toBe(true);
    expect(cfg().remove?.()).toBe('unchanged');
  });
});

// ── opencode ──────────────────────────────────────────────────────────────────

describe('opencode auto-wire', () => {
  const cfg = () => cfgFor('opencode');

  it('detects when ~/.config/opencode exists', () => {
    expect(cfg().detect?.()).toBe(false);
    mkdir('.config/opencode');
    expect(cfg().detect?.()).toBe(true);
  });

  it('writes a TypeScript plugin file', () => {
    mkdir('.config/opencode/plugin');
    const result = cfg().apply?.(BIN);
    expect(result).toBeTruthy();
    expect(exists('.config/opencode/plugin/aiot-telemetry.ts')).toBe(true);
  });

  it('removes the plugin file on uninstall', () => {
    mkdir('.config/opencode/plugin');
    cfg().apply?.(BIN);
    expect(exists('.config/opencode/plugin/aiot-telemetry.ts')).toBe(true);
    cfg().remove?.();
    expect(exists('.config/opencode/plugin/aiot-telemetry.ts')).toBe(false);
  });
});

// ── Codex ─────────────────────────────────────────────────────────────────────

describe('codex auto-wire', () => {
  const cfg = () => cfgFor('codex');

  it('detects when ~/.codex exists', () => {
    expect(cfg().detect?.()).toBe(false);
    mkdir('.codex');
    expect(cfg().detect?.()).toBe(true);
  });

  it('writes either hooks.json or a notify wrapper', () => {
    mkdir('.codex');
    const result = cfg().apply?.(BIN);
    expect(result).toBeTruthy();
    // The adapter picks hooks or notify path depending on codexHooksFeatureEnabled()
    // We just verify something was written.
    const hasHooks = exists('.codex/hooks.json');
    const hasWrapper = exists('.codex/aiot-notify.sh');
    expect(hasHooks || hasWrapper).toBe(true);
  });

  it('removes aiot entries on uninstall', () => {
    mkdir('.codex');
    cfg().apply?.(BIN);
    cfg().remove?.();
    // After removal, hooks.json may still exist but should have no aiot entries
    if (exists('.codex/hooks.json')) {
      const data = readJson('.codex/hooks.json') as {
        hooks?: Record<string, unknown[]>;
      };
      if (data.hooks) {
        for (const entries of Object.values(data.hooks)) {
          for (const entry of entries) {
            const e = entry as { command?: string[] };
            if (Array.isArray(e.command)) {
              expect(e.command[0]).not.toBe(BIN);
            }
          }
        }
      }
    }
    // Wrapper should be removed
    expect(exists('.codex/aiot-notify.sh')).toBe(false);
  });
});

// ── stripOwnedEntries preserves user hooks in mixed groups ────────────────────

describe('stripOwnedEntries mixed-group preservation', () => {
  const cfg = () => cfgFor('claude-code');

  it('removes only aiot hooks from a group that has both aiot and user hooks', () => {
    mkdir('.claude');
    // Create settings with a group that has BOTH a user hook and an aiot hook
    writeFile(
      '.claude/settings.json',
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              hooks: [
                { command: 'my-user-tool', type: 'command' },
                { args: ['hook', 'pre-tool-use'], command: BIN, type: 'command' },
              ],
            },
          ],
        },
      }),
    );
    cfg().apply?.(BIN);
    cfg().remove?.();
    const settings = readJson('.claude/settings.json') as {
      hooks: Record<string, { hooks: { command: string }[] }[]>;
    };
    // The user's hook should still be present in the nested array
    const preToolUse = settings.hooks.PreToolUse ?? [];
    const commands = preToolUse.flatMap((e) => e.hooks.map((h) => h.command));
    expect(commands).toContain('my-user-tool');
    // aiot's hook should be gone
    expect(commands).not.toContain(BIN);
  });
});

// ── Codex hooks.json path (lifecycle hooks) ──────────────────────────────────

describe('codex hooks.json lifecycle path', () => {
  const cfg = () => cfgFor('codex');

  it('removes aiot entries from hooks.json when hooks feature is enabled', () => {
    mkdir('.codex');
    // Enable the hooks feature so applyCodex takes the hooks.json path
    writeFile('.codex/config.toml', '[features]\nhooks = true\n');
    cfg().apply?.(BIN);
    // Verify hooks.json was written
    expect(exists('.codex/hooks.json')).toBe(true);
    // Now remove and verify aiot entries are gone
    cfg().remove?.();
    const data = readJson('.codex/hooks.json') as {
      hooks?: Record<string, unknown[]>;
    };
    if (data.hooks) {
      for (const entries of Object.values(data.hooks)) {
        for (const entry of entries) {
          const e = entry as { command?: string[] };
          if (Array.isArray(e.command)) {
            expect(e.command[0]).not.toBe(BIN);
          }
        }
      }
    }
  });
});

// ── All adapters have detect/apply/remove ─────────────────────────────────────

describe('all adapters support auto-wire', () => {
  for (const [key, adapter] of Object.entries(ADAPTERS)) {
    it(`${key} has detect, apply, and remove`, () => {
      const cfg = adapter.installConfig();
      expect(cfg.detect).toBeDefined();
      expect(cfg.apply).toBeDefined();
      expect(cfg.remove).toBeDefined();
    });
  }
});

describe('remove() reports whether it changed anything', () => {
  it('codex: a leftover aiot-notify.sh wrapper alone counts as removed', () => {
    writeFile('.codex/aiot-notify.sh', '#!/bin/sh\n');

    expect(cfgFor('codex').remove?.()).toBe('removed');

    expect(exists('.codex/aiot-notify.sh')).toBe(false);
  });

  it('gemini-cli: a settings file with only user hooks is unchanged', () => {
    const userHook = { hooks: [{ command: '/usr/bin/notify-send', type: 'command' }] };
    writeFile('.gemini/settings.json', JSON.stringify({ hooks: { SessionStart: [userHook] } }));

    expect(cfgFor('gemini-cli').remove?.()).toBe('unchanged');

    expect(readJson('.gemini/settings.json')).toEqual({ hooks: { SessionStart: [userHook] } });
  });
});

// ── Codex notify path: config.toml edits ──────────────────────────────────────

describe('codex notify wiring in config.toml', () => {
  const cfg = () => cfgFor('codex');
  const wrapper = () => join(tmpHome, '.codex/aiot-notify.sh');
  const toml = () => readFileSync(join(tmpHome, '.codex/config.toml'), 'utf8');
  const parsed = () => Bun.TOML.parse(toml()) as Record<string, unknown>;

  function captureStderr<T>(run: () => T): { err: string; value: T } {
    const orig = process.stderr.write;
    let err = '';
    process.stderr.write = ((chunk: string) => {
      err += chunk;
      return true;
    }) as typeof process.stderr.write;
    try {
      const value = run();
      return { err, value };
    } finally {
      process.stderr.write = orig;
    }
  }

  it('writes a TOP-LEVEL notify above existing tables and keeps the rest byte-identical', () => {
    const before = 'model = "gpt-5.2"\n\n[projects."/w/app"]\ntrust_level = "trusted"\n';
    writeFile('.codex/config.toml', before);
    expect(cfg().apply?.(BIN)).toContain('patched');
    expect(parsed().notify).toEqual([wrapper()]);
    expect(parsed().projects).toEqual({ '/w/app': { trust_level: 'trusted' } });
    expect(toml().endsWith(before)).toBe(true);
    // Re-install changes nothing; uninstall gives the file back exactly.
    const once = toml();
    cfg().apply?.(BIN);
    expect(toml()).toBe(once);
    expect(cfg().remove?.()).toBe('removed');
    expect(toml()).toBe(before);
    expect(exists('.codex/config.toml.aiot-backup')).toBe(false);
  });

  it('creates config.toml when there is none, and removes the file it created', () => {
    mkdir('.codex');
    expect(cfg().apply?.(BIN)).toContain('created');
    expect(parsed().notify).toEqual([wrapper()]);
    expect(cfg().remove?.()).toBe('removed');
    expect(exists('.codex/config.toml')).toBe(false);
  });

  it("refuses to touch a user's own notify, and says how to capture anyway", () => {
    const before = 'notify = ["/usr/bin/my-notifier", "--loud"]\n[tui]\ntheme = "x"\n';
    writeFile('.codex/config.toml', before);
    const { err, value } = captureStderr(() => cfg().apply?.(BIN));
    expect(value).toBeNull();
    expect(err).toContain('/usr/bin/my-notifier');
    expect(err).toContain('hooks = true');
    expect(err).toContain(`${BIN} hook turn-complete --agent codex`);
    expect(toml()).toBe(before);
    expect(exists('.codex/aiot-notify.sh')).toBe(false);
    expect(exists('.codex/config.toml.aiot-backup')).toBe(false);
  });

  it("repairs a file an earlier version broke by adding a second notify to the user's", () => {
    const own = 'notify = ["/usr/bin/mine"]\nmodel = "x"\n';
    writeFile('.codex/config.toml', `${own}notify = ["${wrapper()}"]\n`);
    const { err, value } = captureStderr(() => cfg().apply?.(BIN));
    expect(value).toBeNull();
    expect(err).toContain('/usr/bin/mine');
    expect(err).not.toContain('Nothing was changed');
    expect(toml()).toBe(own);
  });

  it('moves the line an earlier version left inside a table', () => {
    writeFile(
      '.codex/config.toml',
      `[features]\nweb = true\n  notify = [\n    "${wrapper()}",\n  ]\n`,
    );
    cfg().apply?.(BIN);
    expect(parsed().notify).toEqual([wrapper()]);
    expect(parsed().features).toEqual({ web: true });
    cfg().remove?.();
    expect(toml()).toBe('[features]\nweb = true\n');
  });

  it('leaves a notify that chains to our wrapper alone, on install and on uninstall', () => {
    const chained = `notify = ["/opt/other", "--previous-notify", "[\\"${wrapper()}\\"]"]\n`;
    writeFile('.codex/config.toml', chained);
    expect(cfg().apply?.(BIN)).toBeTruthy();
    expect(toml()).toBe(chained);
    const { err, value } = captureStderr(() => cfg().remove?.());
    expect(value).toBe('failed');
    expect(err).toContain("another program's");
    expect(exists('.codex/aiot-notify.sh')).toBe(true);
  });

  it('does not change a config.toml it cannot parse', () => {
    writeFile('.codex/config.toml', 'model = \n');
    const { err, value } = captureStderr(() => cfg().apply?.(BIN));
    expect(value).toBeNull();
    expect(err).toContain('config.toml');
    expect(toml()).toBe('model = \n');
  });

  it('says a file with a date may be fine, and how to wire it by hand', () => {
    const before = 'since = 1979-05-27T07:32:00Z\n';
    writeFile('.codex/config.toml', before);
    const { err, value } = captureStderr(() => cfg().apply?.(BIN));
    expect(value).toBeNull();
    expect(err).toContain('does not support');
    expect(err).toContain(`notify = ["${wrapper()}"]`);
    expect(toml()).toBe(before);
  });

  it('writes through a symlinked config.toml instead of replacing the link', () => {
    writeFile('dotfiles/codex.toml', 'model = "gpt-5.2"\n');
    mkdir('.codex');
    symlinkSync(join(tmpHome, 'dotfiles/codex.toml'), join(tmpHome, '.codex/config.toml'));
    cfg().apply?.(BIN);
    expect(lstatSync(join(tmpHome, '.codex/config.toml')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(tmpHome, 'dotfiles/codex.toml'), 'utf8')).toContain('aiot-notify.sh');
  });

  it('runs a binary whose path holds spaces, a quote and shell syntax', () => {
    const dir = "my tools; touch 'pwned' $(id)";
    const bin = join(tmpHome, dir, 'aiot');
    writeFile(join(dir, 'aiot'), '#!/bin/sh\n{ echo "$@"; cat; } > "$OUT"\n');
    chmodSync(bin, 0o755);
    mkdir('.codex');
    cfg().apply?.(bin);
    const out = join(tmpHome, 'out');
    const r = Bun.spawnSync([wrapper(), '{"type":"agent-turn-complete"}'], {
      cwd: tmpHome,
      env: { OUT: out, PATH: '/usr/bin:/bin' },
    });
    expect(r.exitCode).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe(
      'hook turn-complete --agent codex\n{"type":"agent-turn-complete"}',
    );
    expect(exists('pwned')).toBe(false);
  });

  it('replaces the flat hooks.json entries of earlier versions and stays idempotent', () => {
    writeFile('.codex/config.toml', '[features]\nhooks = true\n');
    writeFile(
      '.codex/hooks.json',
      JSON.stringify({
        hooks: { Stop: [{ command: [BIN, 'hook', 'stop', '--agent', 'codex'], type: 'command' }] },
      }),
    );
    const bin = "/opt/it's here/aiot";
    expect(cfg().apply?.(bin)).toContain('/hooks');
    const once = readFileSync(join(tmpHome, '.codex/hooks.json'), 'utf8');
    cfg().apply?.(bin);
    expect(readFileSync(join(tmpHome, '.codex/hooks.json'), 'utf8')).toBe(once);
    expect((readJson('.codex/hooks.json') as { hooks: { Stop: unknown[] } }).hooks.Stop).toEqual([
      {
        hooks: [
          {
            command: "'/opt/it'\\''s here/aiot' hook stop --agent codex",
            timeout: 5,
            type: 'command',
          },
        ],
      },
    ]);
    expect(cfg().remove?.()).toBe('removed');
    expect(readJson('.codex/hooks.json')).toEqual({ hooks: {} });
  });
});

// ── A user's own data is refused, never replaced ──────────────────────────────

describe('hook config of an unexpected shape', () => {
  for (const [key, rel, event] of [
    ['claude-code', '.claude/settings.json', 'Stop'],
    ['gemini-cli', '.gemini/settings.json', 'SessionEnd'],
  ] as const) {
    it(`${key}: an event that is not an array is refused and left as it was`, () => {
      const before = JSON.stringify({ hooks: { [event]: { mine: true } } });
      writeFile(rel, before);
      const orig = process.stderr.write;
      process.stderr.write = (() => true) as typeof process.stderr.write;
      try {
        expect(cfgFor(key).apply?.(BIN)).toBeNull();
      } finally {
        process.stderr.write = orig;
      }
      expect(readFileSync(join(tmpHome, rel), 'utf8')).toBe(before);
    });
  }
});

// ── Plugin files: ownership is the content, not the name ──────────────────────

describe('plugin-file agents never touch a file aiot did not write', () => {
  const MINE = 'export const telemetry = async () => ({}); // my own\n';
  for (const [key, dir, agent] of [
    ['opencode', '.config/opencode/plugin', 'opencode'],
    ['pi', '.pi/agent/extensions', 'pi'],
    ['omp', '.omp/agent/extensions', 'omp'],
    ['omp', '.omp/agent/hooks', 'omp'],
  ] as const) {
    const ours = `${dir.replace('agent/hooks', 'agent/extensions')}/aiot-telemetry.ts`;
    const generic = `${dir}/telemetry.ts`;
    // The unmarked module earlier versions wrote, reduced to what identifies it.
    const old = `// ~/${generic}\nspawn("/x/aiot", ['hook', kind, '--agent', '${agent}'], {});\n`;
    const text = (rel: string) => readFileSync(join(tmpHome, rel), 'utf8');

    it(`${key} (${dir}): a user's telemetry.ts survives install and uninstall`, () => {
      writeFile(generic, MINE);
      expect(cfgFor(key).remove?.()).toBe('unchanged');
      cfgFor(key).apply?.(BIN);
      expect(text(generic)).toBe(MINE);
      expect(cfgFor(key).remove?.()).toBe('removed');
      expect(text(generic)).toBe(MINE);
      expect(exists(ours)).toBe(false);
    });

    it(`${key} (${dir}): install replaces the old module and gives back the file it overwrote`, () => {
      writeFile(generic, old);
      writeFile(`${generic}.aiot-backup`, MINE);
      cfgFor(key).apply?.(BIN);
      expect(text(ours)).toContain('Managed by aiot');
      expect(text(generic)).toBe(MINE);
      expect(exists(`${generic}.aiot-backup`)).toBe(false);
    });

    it(`${key} (${dir}): uninstall alone cleans up an old module and a backup of our own`, () => {
      writeFile(generic, old);
      writeFile(`${generic}.aiot-backup`, old);
      expect(cfgFor(key).remove?.()).toBe('removed');
      expect(exists(generic)).toBe(false);
      expect(exists(`${generic}.aiot-backup`)).toBe(false);
    });
  }

  it('refuses when a foreign file already has our name', () => {
    writeFile('.pi/agent/extensions/aiot-telemetry.ts', MINE);
    const orig = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      expect(cfgFor('pi').apply?.(BIN)).toBeNull();
    } finally {
      process.stderr.write = orig;
    }
    expect(readFileSync(join(tmpHome, '.pi/agent/extensions/aiot-telemetry.ts'), 'utf8')).toBe(
      MINE,
    );
    expect(cfgFor('pi').remove?.()).toBe('unchanged');
  });
});

// ── wiring: does what is installed cover what this version installs? ─────────

describe('wiring', () => {
  const CONFIG_DIRS: Record<string, string> = {
    'claude-code': '.claude',
    codex: '.codex',
    copilot: '.copilot',
    'gemini-cli': '.gemini',
    omp: '.omp',
    opencode: '.config/opencode',
    pi: '.pi',
  };

  it.each(Object.keys(ADAPTERS))('%s: none before install, current after it', (key) => {
    mkdir(CONFIG_DIRS[key] as string);
    const cfg = cfgFor(key);
    expect(cfg.wiring?.()).toBe('none');
    // A path that has to be quoted, and is not the one `wiring` compares with.
    cfg.apply?.("/opt/it's here/aiot");
    expect(cfg.wiring?.()).toBe('current');
  });

  /** ~/.claude/settings.json as v3.3.0 wrote it: no PostToolUseFailure. */
  function wireClaudeLikeV330(): Record<string, unknown[]> {
    mkdir('.claude');
    cfgFor('claude-code').apply?.(BIN);
    const { hooks } = readJson('.claude/settings.json') as { hooks: Record<string, unknown[]> };
    delete hooks.PostToolUseFailure;
    writeFile('.claude/settings.json', JSON.stringify({ hooks }));
    return hooks;
  }

  it('is outdated when an event has no entry of ours, also when the user has one there', () => {
    const hooks = wireClaudeLikeV330();
    expect(cfgFor('claude-code').wiring?.()).toBe('outdated');
    hooks.PostToolUseFailure = [{ hooks: [{ command: '/usr/bin/lint', type: 'command' }] }];
    writeFile('.claude/settings.json', JSON.stringify({ hooks }));
    expect(cfgFor('claude-code').wiring?.()).toBe('outdated');
    cfgFor('claude-code').apply?.(BIN);
    expect(cfgFor('claude-code').wiring?.()).toBe('current');
  });

  it("ignores a config that holds only the user's own hooks", () => {
    writeFile(
      '.claude/settings.json',
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: 'say done', type: 'command' }] }] } }),
    );
    expect(cfgFor('claude-code').wiring?.()).toBe('none');
  });

  it('is outdated for a plugin whose text changed since', () => {
    mkdir('.pi');
    cfgFor('pi').apply?.(BIN);
    const file = '.pi/agent/extensions/aiot-telemetry.ts';
    const text = readFileSync(join(tmpHome, file), 'utf8');
    writeFile(file, text.replace('detached: true', 'detached: false'));
    expect(cfgFor('pi').wiring?.()).toBe('outdated');
  });

  it('is outdated for a Codex notify line below a table, where Codex never runs it', () => {
    writeFile('.codex/config.toml', '[tui]\nx = 1\n');
    cfgFor('codex').apply?.(BIN);
    expect(cfgFor('codex').wiring?.()).toBe('current');
    const wrapper = join(tmpHome, '.codex/aiot-notify.sh');
    writeFile('.codex/config.toml', `[tui]\nx = 1\nnotify = ["${wrapper}"]\n`);
    expect(cfgFor('codex').wiring?.()).toBe('outdated');
  });

  it('is outdated for Codex hooks in the shape Codex does not run', () => {
    mkdir('.codex');
    writeFile(
      '.codex/hooks.json',
      JSON.stringify({
        hooks: { Stop: [{ command: [BIN, 'hook', 'stop', '--agent', 'codex'], type: 'command' }] },
      }),
    );
    expect(cfgFor('codex').wiring?.()).toBe('outdated');
  });

  it('`aiot status` names the agents to re-install, and says nothing once they are current', async () => {
    const status = async () => {
      const out: string[] = [];
      const write = process.stdout.write;
      process.stdout.write = ((chunk: string) => out.push(chunk) > 0) as typeof write;
      try {
        expect(await runStatus()).toBe(0);
      } finally {
        process.stdout.write = write;
      }
      return out.join('');
    };
    wireClaudeLikeV330();
    expect(await status()).toMatch(/WARNING: .*older aiot.*Claude Code\. Run `aiot install`/);
    cfgFor('claude-code').apply?.(BIN);
    expect(await status()).not.toContain('older aiot');
    // An unreadable config must not break the command.
    writeFile('.claude/settings.json', '{ nope');
    expect(await status()).not.toContain('older aiot');
  });
});
