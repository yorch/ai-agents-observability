import { hostname } from 'node:os';
import { createInterface } from 'node:readline';

import { getWebBaseUrl } from '../lib/config';
import { writeFileAtomic } from '../lib/config-wire';
import { ensureTelemetryHome, identityPath } from '../lib/paths';

const POLL_TIMEOUT_MS = 15 * 60 * 1_000;

type StartResult = {
  device_code: string;
  expires_in: number;
  interval: number;
  user_code: string;
  verification_uri: string;
};

type PollResult =
  | { status: 'pending'; slow_down?: boolean; interval?: number }
  | { github_login: string; hook_token: string; status: 'authorized' };

type TokenResult = { display_name: string; token: string };

// ── Interactive prompts ───────────────────────────────────────────────────────

type Answers = {
  ask(question: string): Promise<string>;
  askSecret(question: string): Promise<string>;
};

/** Prompts on a terminal. */
const terminal: Answers = {
  ask(question) {
    return new Promise((resolve) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      rl.question(question, (answer) => {
        rl.close();
        resolve(answer);
      });
    });
  },
  askSecret(question) {
    return new Promise((resolve) => {
      process.stdout.write(question);
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding('utf8');
      let line = '';
      const handler = (chunk: string) => {
        const read = readKeys(line, chunk);
        line = read.line;
        if (read.end === null) {
          return;
        }
        process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stdin.removeListener('data', handler);
        process.stdout.write('\n');
        if (read.end === 'interrupt') {
          process.exit(1);
        }
        resolve(line);
      };
      process.stdin.on('data', handler);
    });
  },
};

/**
 * Applies what a raw terminal delivered to the line typed so far. A paste, or a fast typist,
 * arrives as one chunk that can already contain the Enter.
 */
export function readKeys(
  line: string,
  chunk: string,
): { end: 'enter' | 'interrupt' | null; line: string } {
  let out = line;
  for (const char of chunk) {
    if (char === '\r' || char === '\n') {
      return { end: 'enter', line: out };
    }
    if (char === '\u0003') {
      return { end: 'interrupt', line: out };
    }
    out = char === '\u007f' || char === '\b' ? out.slice(0, -1) : out + char;
  }
  return { end: null, line: out };
}

/** One answer per line of piped input. Read once: a reader per question would drop the rest. */
function pipedAnswers(): Answers {
  let lines: Promise<string[]> | undefined;
  const next = async (question: string) => {
    process.stdout.write(`${question}\n`);
    lines ??= Bun.stdin.text().then((text) => text.split(/\r?\n/));
    return (await lines).shift() ?? '';
  };
  return { ask: next, askSecret: next };
}

/** The name this machine's token gets in the dashboard, so its owner can tell their machines apart. */
function machineName(): string {
  return hostname();
}

/**
 * A login request. Redirects are refused, as the flusher and shipper refuse them: a 307/308
 * from anything in between would re-POST the email and password to another origin. And it
 * is bounded, so a server that accepts the connection and never answers ends the command.
 */
const LOGIN_TIMEOUT_MS = 30_000;
function loginFetch(url: string, init: RequestInit): Promise<Response> {
  return fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS) });
}

// ── Password-based login ──────────────────────────────────────────────────────

async function runPasswordLogin(api: string): Promise<number> {
  const answers = process.stdin.isTTY ? terminal : pipedAnswers();
  const email = (await answers.ask('Email: ')).trim();
  if (!email) {
    process.stderr.write('Email is required.\n');
    return 1;
  }

  const password = await answers.askSecret('Password: ');
  if (!password) {
    process.stderr.write('Password is required.\n');
    return 1;
  }

  let result: TokenResult;
  try {
    const res = await loginFetch(`${api}/api/auth/token`, {
      body: JSON.stringify({ email, machine: machineName(), password }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    });
    if (res.status === 401) {
      process.stderr.write('Invalid email or password.\n');
      return 1;
    }
    if (!res.ok) {
      const reason = await serverMessage(res);
      process.stderr.write(`Login failed (${res.status})${reason ? `: ${reason}` : '.'}\n`);
      return 1;
    }
    result = (await res.json()) as TokenResult;
  } catch (err) {
    process.stderr.write(`Cannot reach ${api}: ${(err as Error).message}\n`);
    return 1;
  }

  return finishLogin(result.token, result.display_name);
}

/**
 * What the server said about a refusal, or null. The body may come from a proxy, or anyone, so only
 * a short JSON error is shown, without control characters.
 */
async function serverMessage(res: Response): Promise<string | null> {
  if (!res.headers.get('content-type')?.includes('application/json')) {
    return null;
  }
  try {
    const text = await res.text();
    const { error } = (text.length <= 4_096 ? JSON.parse(text) : {}) as { error?: unknown };
    return typeof error === 'string' ? error.replace(/\p{C}/gu, '').slice(0, 200) || null : null;
  } catch {
    return null;
  }
}

// ── Device flow (GitHub OAuth) ────────────────────────────────────────────────

async function runDeviceLogin(api: string): Promise<number> {
  let startResult: StartResult;
  try {
    const res = await loginFetch(`${api}/api/auth/device/start`, { method: 'POST' });
    if (res.status === 503) {
      process.stdout.write('\nThis server does not use GitHub sign-in.\n');
      process.stdout.write('Log in with your email and password instead.\n\n');
      return runPasswordLogin(api);
    }
    if (!res.ok) {
      // A JSON body with a request_id is our server's structured error
      // (jsonError) — the server is reachable, its handler rejected the
      // request. A non-JSON body (e.g. a reverse proxy 502/504) means the
      // server itself is unreachable. Distinguish the two so the user knows
      // where to look. Guard content-type and body size so a misbehaving
      // proxy or MITM can't trick us into parsing a huge or non-JSON body.
      let hint = `Is ${api} reachable?`;
      const ct = res.headers.get('content-type') ?? '';
      if (ct.includes('application/json')) {
        try {
          const text = await res.text();
          if (text.length <= 4_096) {
            const body = JSON.parse(text) as { request_id?: unknown };
            const id = typeof body.request_id === 'string' ? body.request_id : '';
            // Sanitize: keep only URL-safe chars, cap length.
            const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
            if (safeId) {
              hint = `Server returned an error (request_id: ${safeId}). Check the server logs.`;
            }
          }
        } catch {
          // Malformed JSON — keep the reachability hint.
        }
      }
      process.stderr.write(`Failed to start device flow (${res.status}). ${hint}\n`);
      return 1;
    }
    startResult = (await res.json()) as StartResult;
  } catch (err) {
    process.stderr.write(`Cannot reach ${api}: ${(err as Error).message}\n`);
    process.stderr.write('Run `aiot config set web-url <url>` and try again.\n');
    return 1;
  }

  process.stdout.write('\nAuthenticate with GitHub:\n\n');
  process.stdout.write(`  Code: ${startResult.user_code}\n`);
  process.stdout.write(`  URL:  ${startResult.verification_uri}\n\n`);
  process.stdout.write(
    'If you sign in to the dashboard with email and password instead, press Ctrl+C and run\n' +
      '`aiot login --password`.\n\n',
  );
  process.stdout.write('Waiting for authorization...\n');

  let intervalMs = Math.max((startResult.interval ?? 5) * 1_000, 5_000);
  const deadline = Date.now() + Math.min((startResult.expires_in ?? 900) * 1_000, POLL_TIMEOUT_MS);

  while (Date.now() < deadline) {
    await Bun.sleep(intervalMs);

    let pollResult: PollResult;
    try {
      const res = await loginFetch(`${api}/api/auth/device/poll`, {
        body: JSON.stringify({ device_code: startResult.device_code, machine: machineName() }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      });
      if (!res.ok) {
        const reason = await serverMessage(res);
        process.stderr.write(`Login failed (${res.status})${reason ? `: ${reason}` : '.'}\n`);
        return 1;
      }
      pollResult = (await res.json()) as PollResult;
    } catch (err) {
      // Transient network error — retry on next tick; deadline handles timeout.
      process.stderr.write(`Poll network error (retrying): ${(err as Error).message}\n`);
      continue;
    }

    if (pollResult.status === 'pending') {
      // Honor GitHub's slow_down: widen the interval (use the server-provided
      // value if present, otherwise add 5s per GitHub's guidance).
      if (pollResult.slow_down) {
        intervalMs = pollResult.interval ? pollResult.interval * 1_000 : intervalMs + 5_000;
      }
      continue;
    }

    if (pollResult.status !== 'authorized') {
      process.stderr.write(
        `Unexpected poll status: ${String((pollResult as { status: unknown }).status)}\n`,
      );
      return 1;
    }

    const { hook_token, github_login } = pollResult;
    return finishLogin(hook_token, github_login);
  }

  process.stderr.write('Device code expired. Run `aiot login` to try again.\n');
  return 1;
}

// ── Shared helpers ────────────────────────────────────────────────────────────

/**
 * Saves the token and says so. Returns the exit code.
 *
 * The response is whatever answered at `web-url`, so it is checked before it replaces a
 * working identity: a 200 with a JSON body and no token (a wrong URL, a proxy's `{}`) used
 * to overwrite identity.json with `{}`, print "Logged in as undefined", and stop delivery.
 */
function finishLogin(token: unknown, who: unknown): number {
  if (typeof token !== 'string' || token.length === 0) {
    process.stderr.write(
      'Login failed: the server answered without a token. Check `aiot config get web-url`; ' +
        'your existing login, if any, is unchanged.\n',
    );
    return 1;
  }
  const name = typeof who === 'string' && who.length > 0 ? who : 'unknown';
  return saveAndAnnounce(token, name);
}

function saveAndAnnounce(token: string, who: string): number {
  saveIdentity(token, who);
  process.stdout.write(`\nLogged in as ${who}\n`);
  process.stdout.write(
    `Your dashboard lists this machine's token as "${machineName()}" (Settings, Tokens).\n`,
  );
  return 0;
}

function saveIdentity(token: string, userIdClaim: string): void {
  ensureTelemetryHome();
  // Token storage: deliberately a 0600 plaintext JSON file rather than the OS
  // keychain. The hook ships as a `bun build --compile` single binary, where the
  // native `keytar` addon cannot be reliably linked across the four cross-compiled
  // targets, and we need to persist structured identity (token + claim), not just a
  // bare secret. The 0600 file (owner-read/write only) is the same posture as
  // `~/.ssh` keys and `~/.aws/credentials`. The keytar-with-file-fallback path lives
  // in `@ai-agents-observability/auth` (keychain.ts) for non-compiled server contexts.
  // Atomic, so a daemon or hook reading it meanwhile sees the old token or the new one,
  // and the mode holds even over an existing file with a wider one.
  writeFileAtomic(
    identityPath(),
    JSON.stringify({ token, user_id_claim: userIdClaim }, null, 2),
    0o600,
  );
}

// ── Entry point ───────────────────────────────────────────────────────────────

export async function runLogin(args: readonly string[] = []): Promise<number> {
  const unknown = args.filter((a) => a !== '--password' && a !== '--quiet');
  if (unknown.length > 0) {
    process.stderr.write(`Unknown option: ${unknown.join(' ')}\nUsage: aiot login [--password]\n`);
    return 1;
  }
  try {
    const api = getWebBaseUrl();
    return await (args.includes('--password') ? runPasswordLogin(api) : runDeviceLogin(api));
  } catch (err) {
    process.stderr.write(`Configuration error: ${(err as Error).message}\n`);
    return 1;
  }
}
