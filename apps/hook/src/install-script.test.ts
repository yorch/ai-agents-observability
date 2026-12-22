import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Runs the real scripts/install.sh against a fake `curl` that serves a directory, so no
// network is used. The release's checksum file is the only thing that tells a real binary
// from a tampered one, so each way of not having it must stop the install.

const SCRIPT = join(import.meta.dir, '..', '..', '..', 'scripts', 'install.sh');
const TARGET = 'linux-x64';

let root: string;
let assets: string;
let prefix: string;

function executable(path: string, body: string): void {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aiot-install-sh-'));
  assets = join(root, 'assets');
  prefix = join(root, 'prefix');
  const bin = join(root, 'bin');
  for (const dir of [assets, prefix, bin]) {
    mkdirSync(dir);
  }
  executable(join(bin, 'gh'), '#!/bin/sh\nexit 1\n');
  executable(join(bin, 'uname'), '#!/bin/sh\n[ "$1" = -s ] && echo Linux || echo x86_64\n');
  // `curl ... -o <out> [-w fmt] <url>`: copy the asset the URL ends in, or answer 404.
  executable(
    join(bin, 'curl'),
    `#!/bin/bash
fail=0; code=0; out=; url=
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -w) code=1; shift 2 ;;
    -f*) fail=1; shift ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
src="$ASSETS/\${url##*/}"
if [ -f "$src" ]; then cp "$src" "$out"; [ $code = 1 ] && printf 200; exit 0; fi
[ $code = 1 ] && printf 404
[ $fail = 1 ] && exit 22
echo "Not Found" > "$out"
`,
  );
  writeFileSync(join(assets, `aiot-${TARGET}`), 'new launcher');
  writeFileSync(join(assets, `aiot-runtime-${TARGET}`), 'new runtime');
});

afterEach(() => {
  rmSync(root, { force: true, recursive: true });
});

function sums(names: string[]): void {
  const lines = names.map((name) => {
    const hash = createHash('sha256')
      .update(readFileSync(join(assets, name)))
      .digest('hex');
    return `${hash}  ${name}\n`;
  });
  writeFileSync(join(assets, 'SHA256SUMS-hook'), lines.join(''));
}

function run(): { code: number; stderr: string } {
  const r = Bun.spawnSync(['bash', SCRIPT, '--version', 'v9.9.9', '--prefix', prefix], {
    env: { ASSETS: assets, HOME: root, PATH: `${join(root, 'bin')}:/usr/bin:/bin` },
  });
  return { code: r.exitCode, stderr: r.stderr.toString() };
}

const both = [`aiot-${TARGET}`, `aiot-runtime-${TARGET}`];

describe('scripts/install.sh', () => {
  it('installs both verified binaries, executable, leaving no temp file', () => {
    sums(both);
    writeFileSync(join(prefix, 'aiot'), 'old');
    expect(run()).toMatchObject({ code: 0 });
    expect(readFileSync(join(prefix, 'aiot'), 'utf8')).toBe('new launcher');
    expect(readFileSync(join(prefix, 'aiot-runtime'), 'utf8')).toBe('new runtime');
    expect(statSync(join(prefix, 'aiot-runtime')).mode & 0o111).toBe(0o111);
    expect(readdirSync(prefix).sort()).toEqual(['aiot', 'aiot-runtime']);
  });

  for (const [name, arrange] of [
    ['the release has no checksum file', () => {}],
    ['the launcher has no entry', () => sums([`aiot-runtime-${TARGET}`])],
    ['the runtime has no entry', () => sums([`aiot-${TARGET}`])],
    [
      'a checksum does not match',
      () => {
        sums(both);
        writeFileSync(join(assets, `aiot-runtime-${TARGET}`), 'tampered');
      },
    ],
  ] as const) {
    it(`installs nothing when ${name}`, () => {
      arrange();
      writeFileSync(join(prefix, 'aiot'), 'old');
      expect(run().code).toBe(1);
      expect(readFileSync(join(prefix, 'aiot'), 'utf8')).toBe('old');
      expect(existsSync(join(prefix, 'aiot-runtime'))).toBe(false);
    });
  }
});
