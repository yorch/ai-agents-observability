import { afterAll, describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { verifyPassword } from '@ai-agents-observability/auth/password';
import { createClient } from '@ai-agents-observability/db';

const SCRIPT = join(import.meta.dir, 'create-password-user.ts');

function run(args: string[], opts: { db?: string; stdin?: string } = {}) {
  const { DATABASE_URL: _, ...env } = process.env;
  const result = Bun.spawnSync(['bun', SCRIPT, ...args], {
    env: opts.db ? { ...env, DATABASE_URL: opts.db } : env,
    stdin: Buffer.from(opts.stdin ?? ''),
  });
  return {
    code: result.exitCode,
    stderr: result.stderr.toString(),
    stdout: result.stdout.toString(),
  };
}

/** Runs the script on a terminal and answers its prompts in turn. */
async function runAtTerminal(args: string[], db: string, answers: string[]) {
  let output = '';
  const left = [...answers];
  const proc = Bun.spawn(['bun', SCRIPT, ...args], {
    env: { ...process.env, DATABASE_URL: db },
    terminal: {
      data(terminal, data) {
        const text = Buffer.from(data).toString();
        output += text;
        // After the prompt, once the script has turned echo off and is reading.
        if (/: $/.test(text) && left.length > 0) {
          setTimeout(() => terminal.write(`${left.shift()}\n`), 200);
        }
      },
    },
  });
  return { code: await proc.exited, output };
}

describe('arguments', () => {
  it.each([
    [['--email', 'nope'], 'Not a valid email address: nope'],
    [['--email', 'a@example.com', '--role', 'boss'], 'Unknown role: boss'],
    [['--email', 'a@example.com', '--rol', 'member'], "Unknown option '--rol'"],
    [['--github-login', 'octo'], '--github-login only goes with --role'],
    [
      ['--github-login', 'octo', '--role', 'member', '--reset-password'],
      '--github-login only goes with --role',
    ],
    [[], 'Usage:'],
    [['--email', 'a@example.com'], 'DATABASE_URL environment variable is required'],
  ])('refuses %j', (args, message) => {
    const r = run(args);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(message);
  });
});

// NEVER run this against a production (or any shared) database: it creates and deletes users.
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... bun test scripts/create-password-user.test.ts
const url = process.env.DATABASE_URL ?? '';
describe.skipIf(process.env.RUN_DB_TESTS !== '1' || !url)('against Postgres', () => {
  const db = createClient(url);
  const domain = `cpu-${crypto.randomUUID()}.example.com`;
  const email = `ann@${domain}`;
  const login = `cpu_${crypto.randomUUID().slice(0, 8)}`;
  const mine = { OR: [{ email: { endsWith: domain } }, { githubLogin: login }] };
  const find = () => db.user.findUniqueOrThrow({ where: { email } });

  afterAll(async () => {
    await db.auditLog.deleteMany({ where: { targetUser: mine } });
    await db.user.deleteMany({ where: mine });
    await db.$disconnect();
  });

  it('creates the first admin, with the password read from stdin', async () => {
    const r = run(['--email', ` ANN@${domain}`, '--role', 'org-admin'], {
      db: url,
      stdin: ' s3cret password \n',
    });
    expect(r).toMatchObject({ code: 0, stderr: '' });
    expect(r.stdout).toContain(`Org role of ${email}: ORG_ADMIN`);
    const user = await find();
    expect(user.orgRole).toBe('ORG_ADMIN');
    expect(await verifyPassword(' s3cret password ', user.passwordHash as string)).toBe(true);
    const audit = await db.auditLog.findMany({ where: { targetUserId: user.id } });
    expect(audit.map((a) => [a.action, a.actorUserId])).toEqual([['ROLE_GRANT', null]]);
  });

  it('refuses a short password, typed or given, and changes nothing', async () => {
    const other = `short@${domain}`;
    for (const r of [
      run(['--email', other], { db: url, stdin: 'abc12\n' }),
      run(['--email', other, '--password', 'abc12'], { db: url }),
    ]) {
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('at least 12 characters');
    }
    expect(await db.user.findUnique({ where: { email: other } })).toBeNull();
  });

  it('says that a role change keeps the password, and sets a new one on request', async () => {
    const before = await find();
    const again = run(['--email', email, '--role', 'org-admin'], {
      db: url,
      stdin: 'another password\n',
    });
    expect(again.code).toBe(0);
    expect(again.stdout).toContain('password is not changed');
    expect(again.stdout).toContain('--reset-password');
    expect((await find()).passwordHash).toBe(before.passwordHash);

    const reset = run(['--email', email, '--role', 'org-admin', '--reset-password'], {
      db: url,
      stdin: 'another password\n',
    });
    expect(reset).toMatchObject({ code: 0, stderr: '' });
    expect(reset.stdout).toContain('Updated password');
    expect(await verifyPassword('another password', (await find()).passwordHash as string)).toBe(
      true,
    );
    expect(run(['--email', `nobody@${domain}`, '--reset-password'], { db: url }).stderr).toContain(
      'No account with email',
    );
  });

  it('asks twice at a terminal, and refuses two different answers', async () => {
    const before = await find();
    const slip = await runAtTerminal(['--email', email, '--reset-password'], url, [
      'terminal password',
      'terminal passwrod',
    ]);
    expect(slip.output).toContain('The two passwords are not the same');
    expect(slip.output).not.toContain('terminal pass');
    expect(slip.code).toBe(1);
    expect((await find()).passwordHash).toBe(before.passwordHash);

    const ok = await runAtTerminal(['--email', email, '--reset-password'], url, [
      'terminal password',
      'terminal password',
    ]);
    expect(ok.code).toBe(0);
    expect(await verifyPassword('terminal password', (await find()).passwordHash as string)).toBe(
      true,
    );
  });

  it('keeps the password on a role change, and the last admin', async () => {
    const before = await find();
    const others = await db.user.count({
      where: { deactivatedAt: null, id: { not: before.id }, orgRole: 'ORG_ADMIN' },
    });
    const r = run(['--email', email, '--role', 'member'], { db: url });
    if (others === 0) {
      expect(r.stderr).toContain('last org admin');
      expect((await find()).orgRole).toBe('ORG_ADMIN');
    } else {
      expect((await find()).orgRole).toBe('MEMBER');
    }
    expect((await find()).passwordHash).toBe(before.passwordHash);
  });

  it('does not count an admin who asked to be deleted as another admin', async () => {
    await db.user.update({ data: { orgRole: 'ORG_ADMIN' }, where: { email } });
    const leaver = await db.user.create({
      data: { deletionRequests: { create: {} }, email: `leaver@${domain}`, orgRole: 'ORG_ADMIN' },
    });
    const others = await db.user.count({
      where: {
        deactivatedAt: null,
        email: { not: { endsWith: domain } },
        orgRole: 'ORG_ADMIN',
      },
    });
    const r = run(['--email', email, '--role', 'member'], { db: url });
    if (others === 0) {
      expect(r.stderr).toContain('asked for their account to be deleted');
      expect((await find()).orgRole).toBe('ORG_ADMIN');
    }
    await db.deletionRequest.deleteMany({ where: { userId: leaver.id } });
    await db.user.delete({ where: { id: leaver.id } });
  });

  it('gives a role to someone who signed in with GitHub', async () => {
    expect(run(['--github-login', login, '--role', 'org-admin'], { db: url }).stderr).toContain(
      'Sign in to the dashboard with GitHub once',
    );
    const { id } = await db.user.create({ data: { githubLogin: login } });
    expect(run(['--github-login', `@${login}`, '--role', 'org-admin'], { db: url }).code).toBe(0);
    expect((await db.user.findUniqueOrThrow({ where: { id } })).orgRole).toBe('ORG_ADMIN');
  });
});
