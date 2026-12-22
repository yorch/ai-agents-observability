import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runLogin } from './login';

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
    globalThis.fetch = (async (url: string) =>
      Response.json(
        url.endsWith('/start')
          ? { device_code: 'd', user_code: 'U', verification_uri: 'http://x' }
          : { github_login: 'dev', hook_token: 'fresh', status: 'authorized' },
      )) as unknown as typeof fetch;
    const sleep = spyOn(Bun, 'sleep').mockImplementation((async () => {}) as typeof Bun.sleep);
    const write = spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      expect(await runLogin()).toBe(0);
    } finally {
      sleep.mockRestore();
      write.mockRestore();
    }
    expect(JSON.parse(readFileSync(identity, 'utf8'))).toMatchObject({ token: 'fresh' });
    expect(statSync(identity).mode & 0o777).toBe(0o600);
  });
});
