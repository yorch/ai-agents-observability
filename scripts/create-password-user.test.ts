import { expect, it } from 'bun:test';
import { join } from 'node:path';

it('reads the password from stdin when --password is omitted', () => {
  const { DATABASE_URL: _, ...env } = process.env;
  const result = Bun.spawnSync(
    ['bun', join(import.meta.dir, 'create-password-user.ts'), '--email', 'a@example.com'],
    { env, stdin: Buffer.from('s3cret-password\n') },
  );
  const stderr = result.stderr.toString();
  // Past the prompt: the next thing missing is the database.
  expect(stderr).not.toContain('Password is required');
  expect(stderr).toContain('DATABASE_URL environment variable is required');
});
