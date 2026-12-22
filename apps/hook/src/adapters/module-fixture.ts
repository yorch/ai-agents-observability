// Runs a plugin/extension module an adapter generates, for tests: the module is text we
// write into another program's config, so only executing it shows that it works.
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { HookAdapter } from './index';

export type HookCall = { kind: string; payload: Record<string, unknown> };

export async function loadModule(adapter: HookAdapter, bin?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'aiot-module-'));
  const fake = join(dir, 'aiot');
  // $2 is the kind in `aiot hook <kind> --agent <name>`. Renamed when complete.
  writeFileSync(
    fake,
    `#!/bin/sh\nt=$(mktemp "${dir}/tmp.XXXXXX")\ncat > "$t"\nmv "$t" "$t.$2.call"\n`,
  );
  chmodSync(fake, 0o755);
  const file = join(dir, 'module.ts');
  writeFileSync(file, adapter.installConfig().renderSnippet(bin ?? fake));
  return {
    /** Wait for `count` hook calls. */
    async calls(count: number): Promise<HookCall[]> {
      const deadline = Date.now() + 10_000;
      for (;;) {
        const names = readdirSync(dir).filter((n) => n.endsWith('.call'));
        if (names.length >= count || Date.now() > deadline) {
          return names.map((n) => ({
            kind: n.split('.').at(-2) as string,
            payload: JSON.parse(readFileSync(join(dir, n), 'utf8')),
          }));
        }
        await Bun.sleep(20);
      }
    },
    cleanup: () => rmSync(dir, { force: true, recursive: true }),
    module: await import(file),
  };
}
