import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AuditAction, applySqlMigrations, createClient, type PrismaClient } from '../src/index';

/**
 * DB-gated tests for the `*_mcp_oauth` Prisma migration directory
 * (docs/mcp/DESIGN.md 2.2). Skipped unless RUN_DB_TESTS=1 and DATABASE_URL
 * point at a Postgres whose role can CREATE DATABASE; each scenario gets its
 * own scratch database so nothing here touches the shared one.
 *
 *   (a) fresh database, all layers  -> the seven tables match the fixture below
 *   (b) database that already had the init migration applied and recorded
 *       (an "upgraded" install) -> `migrate deploy` produces the same result
 *   (c) the migration applied a second time, and over a partially-missing
 *       state, is a no-op that restores the same result (the guards work)
 *   (d) `prisma migrate diff --from-migrations --to-schema --exit-code` is 0
 *
 * Layer 2 (TimescaleDB) is applied too when the server has the extension, which
 * is the CI case; on plain Postgres only layer 1 runs, which is all this
 * migration touches.
 */

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

const DB_DIR = join(import.meta.dirname, '..');
const MIGRATIONS_DIR = join(DB_DIR, 'prisma', 'migrations');
const INIT = '20260814000000_init';

const TABLES = [
  'oauth_clients',
  'oauth_authorization_requests',
  'oauth_authorization_codes',
  'oauth_tokens',
  'oauth_consents',
  'oauth_confirmations',
  'audit_log_context',
];

// Columns, types, defaults, constraints (incl. FK names and ON UPDATE/DELETE)
// and indexes of the seven tables, sorted bytewise. NOT NULL constraints that
// PG18 also lists in pg_constraint (contype 'n') are excluded; nullability is
// already on the column line.
const DUMP_SQL = `
SELECT line FROM (
  SELECT 'column ' || c.table_name || '.' || c.column_name || ' ' || c.udt_name
         || COALESCE('(' || c.character_maximum_length || ')', '')
         || COALESCE('(' || c.datetime_precision || ')', '')
         || CASE WHEN c.is_nullable = 'NO' THEN ' NOT NULL' ELSE '' END
         || COALESCE(' DEFAULT ' || c.column_default, '') AS line
    FROM information_schema.columns c
   WHERE c.table_schema = 'public' AND c.table_name = ANY($1::text[])
  UNION ALL
  SELECT 'constraint ' || cl.relname || ' ' || co.conname || ' ' || pg_get_constraintdef(co.oid)
    FROM pg_constraint co JOIN pg_class cl ON cl.oid = co.conrelid
   WHERE co.contype <> 'n' AND cl.relnamespace = 'public'::regnamespace AND cl.relname = ANY($1::text[])
  UNION ALL
  SELECT 'index ' || tablename || ' ' || indexdef
    FROM pg_indexes
   WHERE schemaname = 'public' AND tablename = ANY($1::text[])
) t ORDER BY line COLLATE "C"
`;

const EXPECTED: string[] = [
  'column audit_log_context.audit_log_id int8 NOT NULL',
  'column audit_log_context.channel text NOT NULL',
  'column audit_log_context.client_id text',
  'column audit_log_context.request_id text',
  'column audit_log_context.token_jti text',
  'column audit_log_context.tool_name text',
  'column oauth_authorization_codes.client_id uuid NOT NULL',
  'column oauth_authorization_codes.code_challenge text NOT NULL',
  'column oauth_authorization_codes.code_hash text NOT NULL',
  'column oauth_authorization_codes.consumed_at timestamptz(6)',
  'column oauth_authorization_codes.created_at timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP',
  'column oauth_authorization_codes.expires_at timestamptz(6) NOT NULL',
  'column oauth_authorization_codes.family_id uuid NOT NULL',
  'column oauth_authorization_codes.id uuid NOT NULL',
  'column oauth_authorization_codes.redirect_uri text NOT NULL',
  'column oauth_authorization_codes.resource text NOT NULL',
  'column oauth_authorization_codes.scope text NOT NULL',
  'column oauth_authorization_codes.user_id uuid NOT NULL',
  'column oauth_authorization_requests.client_id uuid NOT NULL',
  'column oauth_authorization_requests.code_challenge text NOT NULL',
  'column oauth_authorization_requests.completed_at timestamptz(6)',
  'column oauth_authorization_requests.consent_nonce text NOT NULL',
  'column oauth_authorization_requests.created_at timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP',
  'column oauth_authorization_requests.expires_at timestamptz(6) NOT NULL',
  'column oauth_authorization_requests.id bpchar(43) NOT NULL',
  'column oauth_authorization_requests.redirect_uri text NOT NULL',
  'column oauth_authorization_requests.resource text NOT NULL',
  'column oauth_authorization_requests.scope text NOT NULL',
  'column oauth_authorization_requests.state text',
  'column oauth_clients.client_name text NOT NULL',
  'column oauth_clients.client_uri text',
  'column oauth_clients.created_at timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP',
  'column oauth_clients.disabled_at timestamptz(6)',
  'column oauth_clients.grant_types _text',
  'column oauth_clients.id uuid NOT NULL',
  'column oauth_clients.last_used_at timestamptz(6)',
  'column oauth_clients.logo_uri text',
  'column oauth_clients.redirect_uris _text',
  'column oauth_clients.registration_ip text',
  'column oauth_clients.scope text',
  'column oauth_clients.software_id text',
  'column oauth_clients.software_version text',
  'column oauth_confirmations.approval_nonce text',
  'column oauth_confirmations.approved_at timestamptz(6)',
  'column oauth_confirmations.args_hash text NOT NULL',
  'column oauth_confirmations.before_hash text',
  'column oauth_confirmations.client_id uuid NOT NULL',
  'column oauth_confirmations.consumed_at timestamptz(6)',
  'column oauth_confirmations.created_at timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP',
  'column oauth_confirmations.expires_at timestamptz(6) NOT NULL',
  'column oauth_confirmations.family_id uuid NOT NULL',
  'column oauth_confirmations.id uuid NOT NULL',
  'column oauth_confirmations.mcp_session_id text',
  'column oauth_confirmations.summary jsonb NOT NULL',
  'column oauth_confirmations.tier int4 NOT NULL',
  'column oauth_confirmations.token_hash text NOT NULL',
  'column oauth_confirmations.tool text NOT NULL',
  'column oauth_confirmations.user_id uuid NOT NULL',
  'column oauth_consents.client_id uuid NOT NULL',
  'column oauth_consents.granted_at timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP',
  'column oauth_consents.redirect_uri text NOT NULL',
  'column oauth_consents.revoked_at timestamptz(6)',
  'column oauth_consents.scope text NOT NULL',
  'column oauth_consents.user_id uuid NOT NULL',
  'column oauth_tokens.audience text NOT NULL',
  'column oauth_tokens.client_id uuid NOT NULL',
  'column oauth_tokens.expires_at timestamptz(6) NOT NULL',
  'column oauth_tokens.family_id uuid NOT NULL',
  'column oauth_tokens.id uuid NOT NULL',
  'column oauth_tokens.issued_at timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP',
  'column oauth_tokens.kind text NOT NULL',
  'column oauth_tokens.last_used_at timestamptz(6)',
  'column oauth_tokens.parent_id uuid',
  'column oauth_tokens.revoked_at timestamptz(6)',
  'column oauth_tokens.revoked_reason text',
  'column oauth_tokens.scope text NOT NULL',
  'column oauth_tokens.token_hash text',
  'column oauth_tokens.used_at timestamptz(6)',
  'column oauth_tokens.user_id uuid NOT NULL',
  'constraint audit_log_context audit_log_context_audit_log_id_fkey FOREIGN KEY (audit_log_id) REFERENCES audit_log(id) ON UPDATE CASCADE ON DELETE CASCADE',
  'constraint audit_log_context audit_log_context_pkey PRIMARY KEY (audit_log_id)',
  'constraint oauth_authorization_codes oauth_authorization_codes_client_id_fkey FOREIGN KEY (client_id) REFERENCES oauth_clients(id) ON UPDATE CASCADE ON DELETE CASCADE',
  'constraint oauth_authorization_codes oauth_authorization_codes_pkey PRIMARY KEY (id)',
  'constraint oauth_authorization_codes oauth_authorization_codes_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE',
  'constraint oauth_authorization_requests oauth_authorization_requests_client_id_fkey FOREIGN KEY (client_id) REFERENCES oauth_clients(id) ON UPDATE CASCADE ON DELETE CASCADE',
  'constraint oauth_authorization_requests oauth_authorization_requests_pkey PRIMARY KEY (id)',
  'constraint oauth_clients oauth_clients_pkey PRIMARY KEY (id)',
  'constraint oauth_confirmations oauth_confirmations_client_id_fkey FOREIGN KEY (client_id) REFERENCES oauth_clients(id) ON UPDATE CASCADE ON DELETE CASCADE',
  'constraint oauth_confirmations oauth_confirmations_pkey PRIMARY KEY (id)',
  'constraint oauth_confirmations oauth_confirmations_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE',
  'constraint oauth_consents oauth_consents_client_id_fkey FOREIGN KEY (client_id) REFERENCES oauth_clients(id) ON UPDATE CASCADE ON DELETE CASCADE',
  'constraint oauth_consents oauth_consents_pkey PRIMARY KEY (user_id, client_id)',
  'constraint oauth_consents oauth_consents_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE',
  'constraint oauth_tokens oauth_tokens_client_id_fkey FOREIGN KEY (client_id) REFERENCES oauth_clients(id) ON UPDATE CASCADE ON DELETE CASCADE',
  'constraint oauth_tokens oauth_tokens_pkey PRIMARY KEY (id)',
  'constraint oauth_tokens oauth_tokens_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE',
  'index audit_log_context CREATE INDEX audit_log_context_client_id_idx ON public.audit_log_context USING btree (client_id)',
  'index audit_log_context CREATE UNIQUE INDEX audit_log_context_pkey ON public.audit_log_context USING btree (audit_log_id)',
  'index oauth_authorization_codes CREATE INDEX oauth_authorization_codes_client_id_idx ON public.oauth_authorization_codes USING btree (client_id)',
  'index oauth_authorization_codes CREATE INDEX oauth_authorization_codes_expires_at_idx ON public.oauth_authorization_codes USING btree (expires_at)',
  'index oauth_authorization_codes CREATE INDEX oauth_authorization_codes_user_id_idx ON public.oauth_authorization_codes USING btree (user_id)',
  'index oauth_authorization_codes CREATE UNIQUE INDEX oauth_authorization_codes_code_hash_key ON public.oauth_authorization_codes USING btree (code_hash)',
  'index oauth_authorization_codes CREATE UNIQUE INDEX oauth_authorization_codes_pkey ON public.oauth_authorization_codes USING btree (id)',
  'index oauth_authorization_requests CREATE INDEX oauth_authorization_requests_client_id_idx ON public.oauth_authorization_requests USING btree (client_id)',
  'index oauth_authorization_requests CREATE INDEX oauth_authorization_requests_expires_at_idx ON public.oauth_authorization_requests USING btree (expires_at)',
  'index oauth_authorization_requests CREATE UNIQUE INDEX oauth_authorization_requests_pkey ON public.oauth_authorization_requests USING btree (id)',
  'index oauth_clients CREATE UNIQUE INDEX oauth_clients_pkey ON public.oauth_clients USING btree (id)',
  'index oauth_confirmations CREATE INDEX oauth_confirmations_client_id_idx ON public.oauth_confirmations USING btree (client_id)',
  'index oauth_confirmations CREATE INDEX oauth_confirmations_user_id_expires_at_idx ON public.oauth_confirmations USING btree (user_id, expires_at)',
  'index oauth_confirmations CREATE UNIQUE INDEX oauth_confirmations_pkey ON public.oauth_confirmations USING btree (id)',
  'index oauth_confirmations CREATE UNIQUE INDEX oauth_confirmations_token_hash_key ON public.oauth_confirmations USING btree (token_hash)',
  'index oauth_consents CREATE INDEX oauth_consents_client_id_idx ON public.oauth_consents USING btree (client_id)',
  'index oauth_consents CREATE UNIQUE INDEX oauth_consents_pkey ON public.oauth_consents USING btree (user_id, client_id)',
  'index oauth_tokens CREATE INDEX oauth_tokens_client_id_idx ON public.oauth_tokens USING btree (client_id)',
  'index oauth_tokens CREATE INDEX oauth_tokens_expires_at_idx ON public.oauth_tokens USING btree (expires_at)',
  'index oauth_tokens CREATE INDEX oauth_tokens_family_id_idx ON public.oauth_tokens USING btree (family_id)',
  'index oauth_tokens CREATE INDEX oauth_tokens_user_id_revoked_at_idx ON public.oauth_tokens USING btree (user_id, revoked_at)',
  'index oauth_tokens CREATE UNIQUE INDEX oauth_tokens_pkey ON public.oauth_tokens USING btree (id)',
  'index oauth_tokens CREATE UNIQUE INDEX oauth_tokens_token_hash_key ON public.oauth_tokens USING btree (token_hash)',
];

function mcpOauthDir(): string {
  const dir = readdirSync(MIGRATIONS_DIR).find((d) => d.endsWith('_mcp_oauth'));
  if (!dir) {
    throw new Error('no *_mcp_oauth migration directory');
  }
  return dir;
}

function withDb(url: string, name: string): string {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
}

function prismaCmd(): string[] {
  const bin = join(DB_DIR, '..', '..', 'node_modules', '.bin', 'prisma');
  return existsSync(bin) ? [bin] : ['bunx', 'prisma'];
}

function runPrisma(args: string[], env: Record<string, string>) {
  const [cmd, ...pre] = prismaCmd();
  return spawnSync(cmd as string, [...pre, ...args], {
    cwd: DB_DIR,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

describe.skipIf(!RUN_DB_TESTS)('mcp_oauth migration', () => {
  const suffix = Math.random().toString(36).slice(2, 8);
  let admin: PrismaClient;
  const created: string[] = [];
  const clients: PrismaClient[] = [];

  async function newDb(label: string): Promise<{ url: string; db: PrismaClient }> {
    const name = `oauthmig_${suffix}_${label}`;
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    created.push(name);
    const url = withDb(DATABASE_URL as string, name);
    const db = createClient(url);
    clients.push(db);
    return { db, url };
  }

  async function timescaleAvailable(): Promise<boolean> {
    const rows = await admin.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM pg_available_extensions WHERE name = 'timescaledb'`,
    );
    return (rows[0]?.n ?? 0) > 0;
  }

  async function applyAllLayers(url: string, db: PrismaClient): Promise<void> {
    const ts = await timescaleAvailable();
    if (ts) {
      await db.$executeRawUnsafe('CREATE EXTENSION IF NOT EXISTS timescaledb CASCADE');
    }
    const r = runPrisma(['migrate', 'deploy'], { DATABASE_URL: url });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    if (ts) {
      await applySqlMigrations(db);
    }
  }

  async function dump(db: PrismaClient): Promise<string[]> {
    const rows = await db.$queryRawUnsafe<{ line: string }[]>(DUMP_SQL, TABLES);
    return rows.map((r) => r.line);
  }

  async function enumLabels(db: PrismaClient): Promise<string[]> {
    const rows = await db.$queryRawUnsafe<{ enumlabel: string }[]>(
      `SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
        WHERE t.typname = 'AuditAction' ORDER BY e.enumsortorder`,
    );
    return rows.map((r) => r.enumlabel);
  }

  const migrationSql = () =>
    readFileSync(join(MIGRATIONS_DIR, mcpOauthDir(), 'migration.sql'), 'utf8');

  beforeAll(() => {
    admin = createClient(DATABASE_URL as string);
  });

  afterAll(async () => {
    for (const c of clients) {
      await c.$disconnect();
    }
    for (const name of created) {
      await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
    await admin.$disconnect();
  });

  it('(a) a fresh database gets the seven tables exactly as the fixture says', async () => {
    const { url, db } = await newDb('fresh');
    await applyAllLayers(url, db);
    expect(await dump(db)).toEqual(EXPECTED);
    // Fresh install order == schema order (init's values then the 8 new ones).
    expect(await enumLabels(db)).toEqual(Object.keys(AuditAction));
  });

  it('(b) an already-upgraded database (init applied and recorded) ends up identical', async () => {
    const { url, db } = await newDb('upgrade');
    const ts = await timescaleAvailable();
    if (ts) {
      await db.$executeRawUnsafe('CREATE EXTENSION IF NOT EXISTS timescaledb CASCADE');
    }
    // Simulate an install that predates this migration: init's SQL applied by
    // hand, then recorded so `migrate deploy` treats it as already applied.
    await db.$executeRawUnsafe(readFileSync(join(MIGRATIONS_DIR, INIT, 'migration.sql'), 'utf8'));
    const resolve = runPrisma(['migrate', 'resolve', '--applied', INIT], { DATABASE_URL: url });
    expect(resolve.status, resolve.stdout + resolve.stderr).toBe(0);
    expect(await dump(db)).toEqual([]);

    const r = runPrisma(['migrate', 'deploy'], { DATABASE_URL: url });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    if (ts) {
      await applySqlMigrations(db);
    }

    expect(await dump(db)).toEqual(EXPECTED);
    expect(new Set(await enumLabels(db))).toEqual(new Set(Object.keys(AuditAction)));
  });

  it('(c) applying the migration again, or over a partial state, is a no-op that converges', async () => {
    const { url, db } = await newDb('twice');
    await applyAllLayers(url, db);

    // Second application, verbatim, as one simple-protocol query.
    await db.$executeRawUnsafe(migrationSql());
    expect(await dump(db)).toEqual(EXPECTED);
    const labels = await enumLabels(db);
    expect(labels.length).toBe(new Set(labels).size);

    // Partial state: an FK and an index missing, as if an earlier hand-run died.
    await db.$executeRawUnsafe(
      'ALTER TABLE "oauth_tokens" DROP CONSTRAINT "oauth_tokens_client_id_fkey"',
    );
    await db.$executeRawUnsafe('DROP INDEX "oauth_tokens_family_id_idx"');
    expect(await dump(db)).not.toEqual(EXPECTED);
    await db.$executeRawUnsafe(migrationSql());
    expect(await dump(db)).toEqual(EXPECTED);
  });

  it('(e) the fk_indexes migration restores dropped indexes, and fails fast behind a writer lock', async () => {
    const { url, db } = await newDb('fkidx');
    await applyAllLayers(url, db);
    const fkDir = readdirSync(MIGRATIONS_DIR).find((d) => d.endsWith('_oauth_fk_indexes'));
    const fkSql = readFileSync(join(MIGRATIONS_DIR, fkDir ?? '', 'migration.sql'), 'utf8');
    for (const idx of [
      'oauth_tokens_client_id_idx',
      'oauth_authorization_codes_client_id_idx',
      'oauth_authorization_codes_user_id_idx',
      'oauth_authorization_requests_client_id_idx',
      'oauth_confirmations_client_id_idx',
      'oauth_consents_client_id_idx',
    ]) {
      await db.$executeRawUnsafe(`DROP INDEX "${idx}"`);
    }
    expect(await dump(db)).not.toEqual(EXPECTED);
    await db.$executeRawUnsafe(fkSql);
    expect(await dump(db)).toEqual(EXPECTED);

    // M5: behind a long writer the migration must fail within its lock_timeout
    // (shortened here) instead of waiting indefinitely.
    await db.$executeRawUnsafe('DROP INDEX "oauth_tokens_client_id_idx"');
    const holder = createClient(url);
    clients.push(holder);
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const locked = new Promise<void>((resolveLocked) => {
      holder
        .$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe('LOCK TABLE oauth_tokens IN ACCESS EXCLUSIVE MODE');
            resolveLocked();
            await held;
          },
          { timeout: 60_000 },
        )
        .catch(() => undefined);
    });
    await locked;
    const started = Date.now();
    const quick = fkSql.replace("lock_timeout = '10s'", "lock_timeout = '500ms'");
    expect(quick).not.toBe(fkSql);
    await expect(db.$executeRawUnsafe(quick)).rejects.toThrow(/lock timeout|55P03/i);
    expect(Date.now() - started).toBeLessThan(10_000);
    release();
  }, 60_000);

  it('(d) prisma migrate diff from the migrations to schema.prisma is empty', async () => {
    const { url } = await newDb('diff');
    const { url: shadow } = await newDb('shadow');
    const r = runPrisma(
      [
        'migrate',
        'diff',
        '--from-migrations',
        './prisma/migrations',
        '--to-schema',
        './prisma/schema.prisma',
        '--exit-code',
      ],
      { DATABASE_URL: url, SHADOW_DATABASE_URL: shadow },
    );
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });
});
