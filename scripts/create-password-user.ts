/**
 * Operator script: creates or updates an account that signs in with email and password, and
 * sets org roles. It is how a new install gets its first user and its first org admin.
 * See docs/deploy/README.md, "First user and first admin".
 *
 * Usage:
 *   bun run scripts/create-password-user.ts --email user@example.com \
 *     [--name "Display Name"] [--role org-admin] [--password "s3cr3t"]
 *   bun run scripts/create-password-user.ts --github-login octocat --role org-admin
 *
 * The first form creates the account, or updates the one with that email. It asks for the
 * password when --password is omitted (recommended: the password then stays out of the shell
 * history), except that --role alone on an existing account leaves its password as it is.
 * The second form sets the role of someone who has already signed in with GitHub.
 *
 * Needs DATABASE_URL. The migrations-runner image carries this file, so a production stack can
 * run it without a checkout. Exits non-zero on any error.
 */

import { parseArgs } from 'node:util';
import { hashPassword } from '@ai-agents-observability/auth/password';
import {
  createClient,
  findUserForLogin,
  lockActiveAdmins,
  normalizeEmail,
  type OrgRole,
  type PrismaClient,
  stayingAdmins,
  type User,
  wouldOrphanAdmins,
} from '@ai-agents-observability/db';
import { z } from 'zod';

const USAGE = `Usage:
  create-password-user.ts --email <email> [--name <display name>] [--role <role>] [--password <password>]
  create-password-user.ts --github-login <login> --role <role>
Roles: member, org-admin, viewer-aggregate, investigator`;

const ROLES: Record<string, OrgRole> = {
  investigator: 'INVESTIGATOR',
  member: 'MEMBER',
  'org-admin': 'ORG_ADMIN',
  'viewer-aggregate': 'VIEWER_AGGREGATE',
};

/** The sign-in form accepts no more. */
const MAX_PASSWORD_LENGTH = 1024;

class Refused extends Error {}

function readOptions() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      email: { type: 'string' },
      'github-login': { type: 'string' },
      help: { short: 'h', type: 'boolean' },
      name: { type: 'string' },
      password: { type: 'string' },
      role: { type: 'string' },
    },
  });
  if (values.help) {
    return null;
  }
  const role = values.role === undefined ? undefined : ROLES[values.role.toLowerCase()];
  if (values.role !== undefined && !role) {
    throw new Refused(`Unknown role: ${values.role}\n${USAGE}`);
  }
  const githubLogin = values['github-login']?.trim().replace(/^@/, '');
  const email = normalizeEmail(values.email);
  if (githubLogin) {
    if (!role || email || values.password !== undefined || values.name !== undefined) {
      throw new Refused(`--github-login only goes with --role.\n${USAGE}`);
    }
    return { githubLogin, role };
  }
  if (!email) {
    throw new Refused(USAGE);
  }
  // The same check as the sign-in form: an address it refuses could never sign in.
  if (!z.string().email().safeParse(email).success) {
    throw new Refused(`Not a valid email address: ${email}`);
  }
  return { email, name: values.name?.trim() || undefined, password: values.password, role };
}

function askPassword(): string {
  process.stdout.write('Password: ');
  // POSIX sh, because the container image has no bash. stty fails when stdin is a pipe: fine.
  const { stdout } = Bun.spawnSync(
    [
      'sh',
      '-c',
      `trap 'stty echo 2>/dev/null' EXIT; trap 'exit 130' INT
       stty -echo 2>/dev/null; IFS= read -r PW; printf '%s' "$PW"`,
    ],
    { stderr: 'inherit', stdin: 'inherit', stdout: 'pipe' },
  );
  process.stdout.write('\n');
  return stdout.toString();
}

function checkPassword(password: string): string {
  if (!password) {
    throw new Refused('Password is required');
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new Refused(`The password can be at most ${MAX_PASSWORD_LENGTH} characters long.`);
  }
  return password;
}

async function findByGitHubLogin(db: PrismaClient, login: string): Promise<User> {
  const rows = await db.user.findMany({
    where: { githubLogin: { equals: login, mode: 'insensitive' } },
  });
  // The filter repeats the comparison because the query is an ILIKE.
  const user = rows.find((u) => u.githubLogin?.toLowerCase() === login.toLowerCase());
  if (!user) {
    throw new Refused(
      `No account for GitHub login ${login}. Sign in to the dashboard with GitHub once, then run this again.`,
    );
  }
  return user;
}

/** Sets the role and records it, without ever leaving the install with no org admin. */
async function setRole(db: PrismaClient, user: User, role: OrgRole): Promise<void> {
  await db.$transaction(async (tx) => {
    // setOrgRole in packages/actions does the same, but needs a signed-in admin.
    const admins = await lockActiveAdmins(tx);
    if (role !== 'ORG_ADMIN' && admins.some((a) => a.id === user.id)) {
      if (wouldOrphanAdmins(await stayingAdmins(tx, admins), user.id)) {
        throw new Refused(
          admins.length > 1
            ? 'Every other org admin has asked for their account to be deleted. Make someone else org admin first.'
            : 'This is the last org admin. Make someone else org admin first.',
        );
      }
    }
    await tx.user.update({ data: { orgRole: role }, where: { id: user.id } });
    await tx.auditLog.create({
      data: {
        action: 'ROLE_GRANT',
        justification: `Set org role to ${role} (operator script)`,
        targetUserId: user.id,
      },
    });
  });
}

function refuseDeactivated(user: User, who: string): void {
  if (user.deactivatedAt) {
    throw new Refused(`User ${who} is deactivated. Reactivate the account first.`);
  }
}

async function run(db: PrismaClient, opts: NonNullable<ReturnType<typeof readOptions>>) {
  let user: User;
  let who: string;
  if ('githubLogin' in opts) {
    who = opts.githubLogin;
    user = await findByGitHubLogin(db, who);
    refuseDeactivated(user, who);
  } else {
    const { email, name, role } = opts;
    who = email;
    const existing = await findUserForLogin(db, email);
    if (existing) {
      refuseDeactivated(existing, who);
    }
    // Asked for only when it is needed: a role change alone keeps the password.
    const passwordHash =
      existing && role && opts.password === undefined
        ? undefined
        : await hashPassword(checkPassword(opts.password ?? askPassword()));
    user = existing
      ? await db.user.update({
          data: { ...(name ? { displayName: name } : {}), ...(passwordHash && { passwordHash }) },
          where: { id: existing.id },
        })
      : await db.user.create({
          data: {
            displayName: name ?? email,
            email,
            passwordHash,
            visibilityPolicy: { create: {} },
          },
        });
    if (!existing) {
      console.log(`Created user: ${who} (id: ${user.id})`);
    } else if (passwordHash) {
      console.log(`Updated password for user: ${who} (id: ${user.id})`);
    }
  }

  if (opts.role && opts.role !== user.orgRole) {
    await setRole(db, user, opts.role);
    user = { ...user, orgRole: opts.role };
  }
  console.log(`Org role of ${who}: ${user.orgRole}`);

  const admins = await db.user.count({ where: { deactivatedAt: null, orgRole: 'ORG_ADMIN' } });
  if (admins === 0) {
    console.log(
      'This install has no org admin yet. Run this again with --role org-admin to make this user one.',
    );
  }
}

async function main(): Promise<number> {
  let db: PrismaClient | undefined;
  try {
    const opts = readOptions();
    if (!opts) {
      console.log(USAGE);
      return 0;
    }
    if (!process.env.DATABASE_URL) {
      throw new Refused('DATABASE_URL environment variable is required');
    }
    db = createClient(process.env.DATABASE_URL);
    await run(db, opts);
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(err instanceof Refused ? message : `Error: ${message}`);
    return 1;
  } finally {
    await db?.$disconnect();
  }
}

process.exit(await main());
