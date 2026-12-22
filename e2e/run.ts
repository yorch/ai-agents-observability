/**
 * Runs the browser tests against a real stack: a fresh database, the production build of apps/web
 * and apps/mcp. `bun run test:e2e` builds web and calls this. See README.md.
 *
 * Needs DATABASE_URL of a server where it may create a database. It never touches the database
 * named there: it makes `<name>_e2e` next to it, and drops that at the end.
 */

import { cpSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { hashPassword } from '@ai-agents-observability/auth/password';
import { createClient } from '@ai-agents-observability/db';
import type { Subprocess } from 'bun';
import { generateHmacKey, generateKeypairPem } from '../packages/auth/src/gen-keys';
import { ACCOUNTS, PASSWORD, SESSIONS } from './data';

const ROOT = join(import.meta.dirname, '..');
const RESULTS = join(import.meta.dirname, 'results');
const STANDALONE = join(ROOT, 'apps/web/.next/standalone');
const START_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 12_000;

const children: Subprocess[] = [];
let interrupted = false;

/** Children get PATH and HOME plus what is listed, so a developer's `.env` cannot change a result. */
function start(
  name: string,
  cmd: string[],
  opts: { cwd: string; env: Record<string, string>; show?: boolean },
): Subprocess {
  if (interrupted) {
    throw new Error('Interrupted');
  }
  const out = opts.show ? 'inherit' : openSync(join(RESULTS, `${name}.log`), 'w');
  const child = Bun.spawn(cmd, {
    cwd: opts.cwd,
    env: { HOME: process.env.HOME, PATH: process.env.PATH, ...opts.env },
    stderr: out,
    stdin: 'ignore',
    stdout: out,
  });
  children.push(child);
  return child;
}

async function stopAll(): Promise<void> {
  await Promise.all(
    children.map(async (child) => {
      child.kill('SIGTERM');
      const force = setTimeout(() => child.kill('SIGKILL'), STOP_TIMEOUT_MS);
      await child.exited;
      clearTimeout(force);
    }),
  );
}

function log(name: string): string {
  return readFileSync(join(RESULTS, `${name}.log`), 'utf8').slice(-4000);
}

async function untilHealthy(name: string, child: Subprocess, url: string): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`${name} stopped while starting:\n${log(name)}`);
    }
    const res = await fetch(`${url}/health`).catch(() => null);
    if (res?.ok) {
      return;
    }
    await Bun.sleep(200);
  }
  throw new Error(`${name} did not answer in ${START_TIMEOUT_MS / 1000} s:\n${log(name)}`);
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({ fetch: () => new Response(), hostname: '127.0.0.1', port: 0 });
  const port = probe.port as number;
  await probe.stop(true);
  return port;
}

/** Runs statements on the server DATABASE_URL points at, outside a transaction. */
async function onServer(databaseUrl: string, statements: string[]): Promise<void> {
  const db = createClient(databaseUrl);
  try {
    for (const sql of statements) {
      await db.$executeRawUnsafe(sql);
    }
  } finally {
    await db.$disconnect();
  }
}

async function seed(databaseUrl: string): Promise<void> {
  const db = createClient(databaseUrl);
  try {
    const passwordHash = await hashPassword(PASSWORD);
    const ids = new Map<string, string>();
    for (const { email, name } of Object.values(ACCOUNTS)) {
      const user = await db.user.create({ data: { displayName: name, email, passwordHash } });
      ids.set(email, user.id);
    }
    const startedAt = new Date(Date.now() - 60 * 60_000);
    const endedAt = new Date(startedAt.getTime() + 10 * 60_000);
    for (const { id, owner } of SESSIONS) {
      await db.session.create({
        data: {
          endedAt,
          lastEventAt: endedAt,
          sessionId: id,
          startedAt,
          status: 'COMPLETED',
          userId: ids.get(owner.email) as string,
        },
      });
    }
  } finally {
    await db.$disconnect();
  }
}

async function main(): Promise<number> {
  const serverUrl = process.env.DATABASE_URL;
  if (!serverUrl) {
    throw new Error('DATABASE_URL is required: a Postgres server with TimescaleDB.');
  }
  if (!existsSync(join(STANDALONE, 'apps/web/server.js'))) {
    throw new Error('apps/web is not built. Run `bun run test:e2e`, which builds it first.');
  }
  rmSync(RESULTS, { force: true, recursive: true });
  mkdirSync(RESULTS, { recursive: true });

  const e2eUrl = new URL(serverUrl);
  const name = `${decodeURIComponent(e2eUrl.pathname.slice(1))}_e2e`;
  e2eUrl.pathname = `/${encodeURIComponent(name)}`;
  const DATABASE_URL = e2eUrl.toString();
  const quoted = `"${name.replaceAll('"', '""')}"`;
  const drop = `DROP DATABASE IF EXISTS ${quoted} WITH (FORCE)`;

  // Stands in for S3 and ingest, which these flows do not use. apps/mcp only wants to see its
  // bucket at startup (a HEAD request). Everything else is a 404, as from an empty store.
  const stub = Bun.serve({
    fetch: (req) => new Response(null, { status: req.method === 'HEAD' ? 200 : 404 }),
    hostname: '127.0.0.1',
    port: 0,
  });

  try {
    await onServer(serverUrl, [drop, `CREATE DATABASE ${quoted} TEMPLATE template0`]);
    const migrate = start('migrate', ['bun', 'run', 'src/deploy.ts'], {
      cwd: join(ROOT, 'packages/db'),
      env: { DATABASE_URL },
    });
    if ((await migrate.exited) !== 0) {
      throw new Error(`Migrations failed:\n${log('migrate')}`);
    }
    await seed(DATABASE_URL);

    const [webPort, mcpPort] = [await freePort(), await freePort()];
    // `localhost`, not an address: browsers store `Secure` cookies from it over plain http.
    const webUrl = `http://localhost:${webPort}`;
    const mcpUrl = `http://localhost:${mcpPort}`;
    const webKeys = generateKeypairPem();
    const mcpKeys = generateKeypairPem();
    const shared = {
      DATABASE_URL,
      INGEST_URL: stub.url.origin,
      MCP_PUBLIC_URL: mcpUrl,
      S3_ACCESS_KEY_ID: 'e2e',
      S3_BUCKET: 'e2e',
      S3_ENDPOINT: stub.url.origin,
      S3_SECRET_ACCESS_KEY: 'e2e',
      TRUSTED_PROXY_COUNT: '0',
    };

    cpSync(join(ROOT, 'apps/web/.next/static'), join(STANDALONE, 'apps/web/.next/static'), {
      recursive: true,
    });
    const web = start('web', ['node', 'apps/web/server.js'], {
      cwd: STANDALONE,
      env: {
        ...shared,
        APP_BASE_URL: webUrl,
        HOSTNAME: 'localhost',
        JWT_ED25519_PRIVATE_KEY: webKeys.privatePem,
        JWT_ED25519_PUBLIC_KEY: webKeys.publicPem,
        NODE_ENV: 'production',
        PORT: String(webPort),
      },
    });
    const mcp = start('mcp', ['bun', 'run', 'src/index.ts'], {
      cwd: join(ROOT, 'apps/mcp'),
      env: {
        ...shared,
        MCP_HMAC_KEY: generateHmacKey(),
        MCP_JWT_ED25519_PRIVATE_KEY: mcpKeys.privatePem,
        MCP_JWT_ED25519_PUBLIC_KEY: mcpKeys.publicPem,
        // `production` insists on https for the public URL.
        NODE_ENV: 'development',
        PORT: String(mcpPort),
        WEB_PUBLIC_URL: webUrl,
      },
    });
    await Promise.all([untilHealthy('web', web, webUrl), untilHealthy('mcp', mcp, mcpUrl)]);

    const tests = start(
      'playwright',
      [
        join(ROOT, 'node_modules/.bin/playwright'),
        'test',
        '--config',
        join(import.meta.dirname, 'playwright.config.ts'),
        '--trace',
        'off',
        ...process.argv.slice(2),
      ],
      {
        cwd: ROOT,
        env: {
          E2E_MCP_URL: mcpUrl,
          E2E_WEB_URL: webUrl,
          ...pick('CI', 'E2E_CHROMIUM_PATH', 'FORCE_COLOR', 'PLAYWRIGHT_BROWSERS_PATH'),
        },
        show: true,
      },
    );
    return await tests.exited;
  } finally {
    await stopAll();
    await stub.stop(true);
    await onServer(serverUrl, [drop]);
  }
}

function pick(...names: string[]): Record<string, string> {
  return Object.fromEntries(names.flatMap((n) => (process.env[n] ? [[n, process.env[n]]] : [])));
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  // Stopping the children makes whatever main() waits for fail, and its `finally` cleans up.
  process.on(signal, () => {
    interrupted = true;
    for (const child of children) {
      child.kill('SIGTERM');
    }
  });
}

try {
  process.exit(await main());
} catch (err) {
  console.error(interrupted ? 'Interrupted.' : err);
  process.exit(1);
}
