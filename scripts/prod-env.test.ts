import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, 'prod-env.py');
const dir = mkdtempSync(join(tmpdir(), 'prod-env-test-'));
afterAll(() => rmSync(dir, { force: true, recursive: true }));

function run(command: string, env: string) {
  const result = Bun.spawnSync(['python3', SCRIPT, command, '--env', env]);
  return { code: result.exitCode, out: `${result.stdout}${result.stderr}` };
}

describe('prod-env.py', () => {
  it('init generates tagged secrets and leaves no inline comments', () => {
    const env = join(dir, 'init.env');
    expect(run('init', env).code).toBe(0);
    const content = readFileSync(env, 'utf8');
    expect(content).toMatch(/^POSTGRES_PASSWORD=[0-9a-f]{48}$/m);
    expect(content).toMatch(/^JWT_ED25519_PRIVATE_KEY=$/m);
    expect(content).not.toMatch(/^[A-Z0-9_]+=.*[ \t]#/m);
    expect(content).not.toMatch(/^[A-Z0-9_]+=""/m);
  });

  it('the template writes blank tagged values as "" so Compose guards fail', () => {
    const template = readFileSync(join(import.meta.dir, '..', '.env.production.example'), 'utf8');
    expect(template).not.toMatch(/^[A-Z0-9_]+=[ \t]+#/m);
  });

  it('object-store preflight reads `""  # tag` as empty', () => {
    const env = join(dir, 'preflight.env');
    writeFileSync(env, 'S3_SECRET_ACCESS_KEY=""  # @min=16\nMINIO_ROOT_PASSWORD=short\n');
    const script = join(import.meta.dir, 'check-object-store.sh');
    // Falls back to the legacy secret, which is too short.
    expect(Bun.spawnSync(['bash', script, env]).stderr.toString()).toContain('is 5 characters');
  });

  it('check rejects blank required values', () => {
    const env = join(dir, 'blank.env');
    run('init', env);
    const { code, out } = run('check', env);
    expect(code).toBe(1);
    expect(out).toContain('GITHUB_APP_ID: required but empty');
  });

  it('check rejects an inline comment without printing the value', () => {
    const env = join(dir, 'inline.env');
    writeFileSync(env, 'LOG_LEVEL=sentinel-value # note\n');
    const { code, out } = run('check', env);
    expect(code).toBe(1);
    expect(out).toContain('LOG_LEVEL: inline comment');
    expect(out).not.toContain('sentinel-value');
  });

  it('keys refuses to generate S3 credentials over legacy MinIO ones', () => {
    const env = join(dir, 'legacy.env');
    const content = 'MINIO_ROOT_USER=olduser\nMINIO_ROOT_PASSWORD=old-secret-0123456789\n';
    writeFileSync(env, content);
    expect(run('keys', env).code).toBe(1);
    expect(readFileSync(env, 'utf8')).toBe(content);
  });
});
