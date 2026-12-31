import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

import { readKeys, runLogin } from './login';

// ── Helpers ───────────────────────────────────────────────────────────────────

let tmpHome: string;
let origFetch: typeof fetch;

beforeEach(() => {
  tmpHome = mkdtempSync(join(tmpdir(), 'aiot-login-test-'));
  process.env.AIOT_CONFIG = join(tmpHome, 'config.json');
  process.env.AIOT_HOME = tmpHome;
  process.env.AIOT_API = 'http://localhost:9999';
  origFetch = globalThis.fetch;
});

afterEach(() => {
  rmSync(tmpHome, { force: true, recursive: true });
  globalThis.fetch = origFetch;
  delete process.env.AIOT_API;
  delete process.env.AIOT_CONFIG;
  delete process.env.AIOT_HOME;
});

async function captureStderr(fn: () => Promise<number>): Promise<{ code: number; stderr: string }> {
  const chunks: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk: string | Uint8Array) => {
    chunks.push(String(chunk));
    return true;
  };
  let code: number;
  try {
    code = await fn();
  } finally {
    process.stderr.write = orig;
  }
  return { code, stderr: chunks.join('') };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('login device flow error messages', () => {
  it('surfaces request_id from a structured server error (502)', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'Device flow start failed', request_id: 'abc-123' }), {
        headers: { 'content-type': 'application/json' },
        status: 502,
      })) as unknown as typeof fetch;

    const { code, stderr } = await captureStderr(() => runLogin());
    expect(code).toBe(1);
    expect(stderr).toContain('502');
    expect(stderr).toContain('abc-123');
    expect(stderr).toContain('Server returned an error');
    expect(stderr).not.toContain('reachable');
  });

  it('keeps the reachability hint for a non-JSON proxy error', async () => {
    globalThis.fetch = (async () =>
      new Response('<html>502 Bad Gateway</html>', {
        headers: { 'content-type': 'text/html' },
        status: 502,
      })) as unknown as typeof fetch;

    const { code, stderr } = await captureStderr(() => runLogin());
    expect(code).toBe(1);
    expect(stderr).toContain('502');
    expect(stderr).toContain('reachable');
    expect(stderr).not.toContain('request_id');
  });

  it('sanitizes request_id — strips non-URL-safe chars', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'fail', request_id: 'abc\x1b[2J;rm-rf' }), {
        headers: { 'content-type': 'application/json' },
        status: 502,
      })) as unknown as typeof fetch;

    const { stderr } = await captureStderr(() => runLogin());
    expect(stderr).toContain('abc2Jrm-rf');
    expect(stderr).not.toContain('\x1b');
  });
});

describe('login identity file', () => {
  it('ends up owner-only even over an existing file with a wider mode', async () => {
    const identity = join(tmpHome, 'identity.json');
    writeFileSync(identity, '{"token":"old"}', { mode: 0o644 });
    let polled: unknown;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      if (url.endsWith('/start')) {
        return Response.json({ device_code: 'd', user_code: 'U', verification_uri: 'http://x' });
      }
      polled = JSON.parse(String(init.body));
      return Response.json({ github_login: 'dev', hook_token: 'fresh', status: 'authorized' });
    }) as unknown as typeof fetch;
    const sleep = spyOn(Bun, 'sleep').mockImplementation((async () => {}) as typeof Bun.sleep);
    const write = spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      expect(await runLogin()).toBe(0);
    } finally {
      sleep.mockRestore();
      write.mockRestore();
    }
    expect(JSON.parse(readFileSync(identity, 'utf8'))).toMatchObject({ token: 'fresh' });
    expect(polled).toEqual({ device_code: 'd', machine: hostname() });
    expect(statSync(identity).mode & 0o777).toBe(0o600);
  });
});

describe('readKeys', () => {
  it('sees the Enter inside a pasted chunk, and stops there', () => {
    expect(readKeys('', 's3cret\r')).toEqual({ end: 'enter', line: 's3cret' });
    expect(readKeys('a', 'b\nrest')).toEqual({ end: 'enter', line: 'ab' });
  });

  it('applies backspace and Ctrl+C wherever they are in the chunk', () => {
    expect(readKeys('ab', '\u007f\u007fcd')).toEqual({ end: null, line: 'cd' });
    expect(readKeys('ab', 'c\u0003')).toMatchObject({ end: 'interrupt' });
  });
});

// The real CLI against a real server: how stdin is read and what is sent cannot be mocked usefully.
describe('aiot login (subprocess)', () => {
  type Seen = { body: Record<string, unknown>; path: string };

  async function login(
    args: string[],
    stdin: string,
    answer: (path: string) => Response,
  ): Promise<{ code: number; seen: Seen[]; stderr: string; stdout: string }> {
    const seen: Seen[] = [];
    const server = Bun.serve({
      async fetch(req) {
        const path = new URL(req.url).pathname;
        seen.push({ body: (await req.json().catch(() => ({}))) as Seen['body'], path });
        return answer(path);
      },
      hostname: '127.0.0.1',
      port: 0,
    });
    try {
      const proc = Bun.spawn(['bun', join(import.meta.dir, '..', 'cli.ts'), 'login', ...args], {
        env: { ...process.env, AIOT_API: `http://127.0.0.1:${server.port}` },
        stderr: 'pipe',
        stdin: Buffer.from(stdin),
        stdout: 'pipe',
        timeout: 15_000,
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { code, seen, stderr, stdout };
    } finally {
      server.stop(true);
    }
  }

  const token = () => Response.json({ display_name: 'Ann', token: 'cct_x' });

  it('--password skips GitHub, reads piped answers, and sends the machine name', async () => {
    const r = await login(['--password'], 'ann@example.com\ns3cret\n', token);
    expect(r).toMatchObject({ code: 0 });
    expect(r.seen).toEqual([
      {
        body: { email: 'ann@example.com', machine: hostname(), password: 's3cret' },
        path: '/api/auth/token',
      },
    ]);
    expect(r.stdout).toContain(`"${hostname()}"`);
    expect(readFileSync(join(tmpHome, 'identity.json'), 'utf8')).toContain('cct_x');
  });

  it('falls back to a password when the server has no GitHub sign-in', async () => {
    const r = await login([], 'ann@example.com\ns3cret\n', (path) =>
      path.endsWith('/start') ? new Response(null, { status: 503 }) : token(),
    );
    expect(r.code).toBe(0);
    expect(r.seen.map((s) => s.path)).toEqual(['/api/auth/device/start', '/api/auth/token']);
  });

  it('keeps the existing login when the server answers 200 without a token', async () => {
    writeFileSync(join(tmpHome, 'identity.json'), '{"token":"cct_old","user_id_claim":"ann"}');
    const r = await login(['--password'], 'ann@example.com\ns3cret\n', () => Response.json({}));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('without a token');
    expect(readFileSync(join(tmpHome, 'identity.json'), 'utf8')).toContain('cct_old');
  });

  it('does not follow a redirect with the password', async () => {
    const r = await login(['--password'], 'ann@example.com\ns3cret\n', (path) =>
      path.endsWith('/token')
        ? new Response(null, { headers: { location: '/elsewhere' }, status: 307 })
        : token(),
    );
    expect(r.code).toBe(1);
    expect(r.seen.map((s) => s.path)).toEqual(['/api/auth/token']);
  });

  it('says why the server refused', async () => {
    const r = await login(['--password'], 'ann@example.com\ns3cret\n', () =>
      Response.json(
        { error: 'Too many login attempts. Try again in 15 minutes.' },
        { status: 429 },
      ),
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('(429): Too many login attempts. Try again in 15 minutes.');
  });

  it('refuses an option it does not know', async () => {
    const r = await login(['--pasword'], '', token);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Unknown option: --pasword');
    expect(r.seen).toEqual([]);
  });
});
