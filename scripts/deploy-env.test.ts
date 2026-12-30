/**
 * Every deployment path must give each service the variables its own config
 * needs, and no other service's secrets. The compose files and the Helm chart are
 * rendered with their real tools, then each app's real loadConfig() runs on the
 * environment the container would get.
 *
 * Needs `docker compose` / `helm`. A path is skipped where its tool is missing,
 * except in CI, where a missing tool fails.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const dir = mkdtempSync(join(tmpdir(), 'deploy-env-'));
afterAll(() => rmSync(dir, { force: true, recursive: true }));

type Env = Record<string, string>;
type Services = Record<string, Env>;

const APPS = {
  'github-app': { config: 'apps/github-app/src/config.ts', port: 'github_app' },
  ingest: { config: 'apps/ingest/src/config.ts', port: 'ingest' },
  mcp: { config: 'apps/mcp/src/config.ts', port: 'mcp' },
  web: { config: 'apps/web/src/lib/config.ts', port: 'web' },
} as const;
type App = keyof typeof APPS;

const ed25519 = () => {
  const pair = generateKeyPairSync('ed25519');
  return [
    pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    pair.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  ] as const;
};
const [webPrivate, webPublic] = ed25519();
const [mcpPrivate, mcpPublic] = ed25519();
const appKey = Buffer.from(
  generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
    format: 'pem',
    type: 'pkcs1',
  }),
).toString('base64');

function run(cmd: string[], env: Env = {}): string {
  const result = Bun.spawnSync(cmd, { cwd: root, env: { ...process.env, ...env } });
  if (result.exitCode !== 0) {
    throw new Error(`${cmd.join(' ')}\n${result.stderr}`);
  }
  return result.stdout.toString();
}

const has = (cmd: string[]) => {
  try {
    return Bun.spawnSync(cmd).exitCode === 0;
  } catch {
    return false;
  }
};
const skipCompose = !process.env.CI && !has(['docker', 'compose', 'version']);
const skipHelm = !process.env.CI && !has(['helm', 'version']);

/** Run the app's own config loader on `env`; returns the parsed config. */
function loadConfig(app: App, env: Env): Record<string, unknown> {
  const { config } = APPS[app];
  const source = `const m = await import(${JSON.stringify(join(root, config))});
    console.log(JSON.stringify((m.loadConfig ?? m.getConfig)()));`;
  const result = Bun.spawnSync(['bun', '-e', source], {
    // Only what the container gets, plus what bun itself needs.
    env: { HOME: process.env.HOME ?? '', PATH: process.env.PATH ?? '', ...env },
  });
  if (result.exitCode !== 0) {
    throw new Error(`${app} rejects its environment:\n${result.stderr}`);
  }
  return JSON.parse(result.stdout.toString());
}

// Names that hold a credential. The object store's access key id counts: it is half
// of a pair no other service should hold.
const SECRET =
  /(PASSWORD|SECRET|TOKEN|API_KEY|ADMIN_KEY|PRIVATE_KEY|HMAC_KEY|ACCESS_KEY_ID|ACCESS_KEY)(_OVERRIDE)?$|^DATABASE_URL_OVERRIDE$|^MINIO_ROOT_USER$/;

/** Every variable the service reads: its config module, plus web's key loader. */
function readBy(app: App): Set<string> {
  const files: string[] = [APPS[app].config];
  if (app === 'web') {
    files.push('packages/auth/src/keys.ts');
  }
  const source = files.map((f) => readFileSync(join(root, f), 'utf8')).join('\n');
  return new Set([...source.matchAll(/\benv\.([A-Z][A-Z0-9_]+)/g)].map((m) => m[1] as string));
}

function checkServices(services: Services, apps: App[]) {
  for (const app of apps) {
    const env = services[app];
    if (!env) {
      throw new Error(`${app} is not deployed`);
    }
    const config = loadConfig(app, env);
    if (app === 'web') {
      // Read lazily by packages/auth, so the config does not check them.
      expect(env.JWT_ED25519_PRIVATE_KEY).toBeTruthy();
      expect(env.JWT_ED25519_PUBLIC_KEY).toBeTruthy();
      // The consent and approval pages answer 404 without the issuer.
      expect(config.mcpPublicUrl).toBe(services.mcp?.MCP_PUBLIC_URL);
      expect(config.ingestUrl).toBeTruthy();
    }
    const reads = readBy(app);
    const foreign = Object.entries(env).filter(([k, v]) => v && SECRET.test(k) && !reads.has(k));
    expect({ app, foreign: foreign.map(([k]) => k) }).toEqual({ app, foreign: [] });
  }
}

describe.skipIf(skipCompose)('docker compose', () => {
  type ComposeModel = {
    services: Record<
      string,
      {
        environment?: Record<string, string | null>;
        ports?: { host_ip?: string; target: number }[];
      }
    >;
  };

  function render(files: string[], envFile: string): ComposeModel {
    const args = files.flatMap((f) => ['-f', `docker-compose.${f}.yml`]);
    return JSON.parse(
      run(['docker', 'compose', '--env-file', envFile, ...args, 'config', '--format', 'json'], {
        APP_ENV_FILE: envFile,
      }),
    );
  }

  const environments = (model: ComposeModel): Services =>
    Object.fromEntries(
      Object.entries(model.services).map(([name, s]) => [
        name,
        Object.fromEntries(Object.entries(s.environment ?? {}).map(([k, v]) => [k, v ?? ''])),
      ]),
    );

  /** A production env file with every variable of the template set, secrets included. */
  function prodEnv(name: string): string {
    const file = join(dir, name);
    run(['python3', 'scripts/prod-env.py', 'init', '--env', file]);
    const values: Env = {
      GITHUB_APP_ID: '1',
      // Host ports only: the containers must not move with them.
      GITHUB_APP_PORT: '18081',
      GITHUB_APP_PRIVATE_KEY: appKey,
      INGEST_PORT: '18080',
      JWT_ED25519_PRIVATE_KEY: webPrivate.replaceAll('\n', '\\n'),
      JWT_ED25519_PUBLIC_KEY: webPublic.replaceAll('\n', '\\n'),
      MCP_HMAC_KEY: 'k'.repeat(32),
      MCP_JWT_ED25519_PRIVATE_KEY: mcpPrivate.replaceAll('\n', '\\n'),
      MCP_JWT_ED25519_PUBLIC_KEY: mcpPublic.replaceAll('\n', '\\n'),
      MCP_PUBLIC_URL: 'https://mcp.example.com',
      TRUSTED_PROXY_COUNT: '1',
      WEB_PUBLIC_URL: 'https://app.example.com',
    };
    // Optional secrets are commented out in the template; set them all here.
    const template = readFileSync(join(root, '.env.production.example'), 'utf8');
    for (const [, key] of template.matchAll(/^# ([A-Z][A-Z0-9_]+)=/gm)) {
      if (key && SECRET.test(key)) {
        values[key] = `test-${key.toLowerCase()}`;
      }
    }
    for (const domain of ['APP', 'INGEST', 'MCP', 'GITHUB', 'GRAFANA']) {
      values[`DOMAIN_${domain}`] = `${domain.toLowerCase()}.example.com`;
    }
    appendFileSync(
      file,
      `\n${Object.entries(values)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n')}\n`,
    );
    return file;
  }

  it('production: each service boots and holds only its own secrets', () => {
    const model = render(['infra', 'prod'], prodEnv('prod.env'));
    const services = environments(model);
    checkServices(services, ['web', 'ingest', 'github-app', 'mcp']);
    expect(Object.keys(services.migrations ?? {})).toEqual(['DATABASE_URL']);
    expect(loadConfig('ingest', services.ingest as Env).port).toBe(4000);
    expect(loadConfig('github-app', services['github-app'] as Env).port).toBe(4001);
  });

  it('production: only web, ingest and github-app publish beyond loopback', () => {
    const { services } = render(['infra', 'prod'], prodEnv('ports.env'));
    const open = Object.entries(services)
      .filter(([, s]) => s.ports?.some((p) => p.host_ip !== '127.0.0.1'))
      .map(([name]) => name);
    expect(open.sort()).toEqual(['github-app', 'ingest', 'web']);
  });

  it('production behind Traefik: same environment, no published port', () => {
    const model = render(['infra', 'prod', 'traefik'], prodEnv('traefik.env'));
    checkServices(environments(model), ['web', 'ingest', 'github-app', 'mcp']);
    expect(Object.values(model.services).flatMap((s) => s.ports ?? [])).toEqual([]);
  });

  it('dockerized development: each service boots', () => {
    const file = join(dir, 'dev.env');
    const pem = (s: string) => s.replaceAll('\n', '\\n');
    appendFileSync(
      file,
      `${readFileSync(join(root, '.env.example'), 'utf8')}
MCP_HMAC_KEY=${'k'.repeat(32)}
MCP_JWT_ED25519_PRIVATE_KEY="${pem(mcpPrivate)}"
MCP_JWT_ED25519_PUBLIC_KEY="${pem(mcpPublic)}"
JWT_ED25519_PRIVATE_KEY="${pem(webPrivate)}"
JWT_ED25519_PUBLIC_KEY="${pem(webPublic)}"
GITHUB_APP_ID=1
GITHUB_APP_PRIVATE_KEY=${appKey}
GITHUB_APP_WEBHOOK_SECRET=secret
GITHUB_APP_PORT=18081
`,
    );
    const args = ['infra', 'app'].flatMap((f) => ['-f', `docker-compose.${f}.yml`]);
    const model = JSON.parse(
      run([
        ...['docker', 'compose', '--env-file', file, '--profile', 'pr-loop'],
        ...args,
        ...['config', '--format', 'json'],
      ]),
    ) as ComposeModel;
    const services = environments(model);
    checkServices(services, ['web', 'ingest', 'github-app', 'mcp']);
    expect(loadConfig('github-app', services['github-app'] as Env).port).toBe(4001);
  });
});

describe.skipIf(skipHelm)('helm chart', () => {
  const CHART = 'deploy/helm/ai-agents-observability';
  type EnvVar = {
    name: string;
    value?: string;
    valueFrom?: { secretKeyRef: { key: string; name: string; optional?: boolean } };
  };
  type Manifest = {
    kind: string;
    metadata: {
      annotations?: Record<string, string>;
      labels: Record<string, string>;
      name: string;
    };
    // biome-ignore lint/suspicious/noExplicitAny: rendered Kubernetes manifests
    spec?: any;
    stringData?: Record<string, string>;
  };

  const APP_SECRETS = {
    githubAppId: '1',
    githubAppPrivateKey: appKey,
    githubAppWebhookSecret: 'whsecret',
    githubOAuthClientId: 'id',
    githubOAuthClientSecret: 'secret',
    jwtPrivateKey: webPrivate,
    jwtPublicKey: webPublic,
    mcpHmacKey: 'k'.repeat(32),
    mcpJwtPrivateKey: mcpPrivate,
    mcpJwtPublicKey: mcpPublic,
  };
  const MCP = {
    enabled: true,
    publicUrl: 'https://mcp.example.com',
    trustedProxyCount: 1,
    webPublicUrl: 'https://app.example.com',
  };

  async function render(name: string, values: unknown): Promise<Manifest[]> {
    const file = join(dir, `${name}.json`);
    // These renders keep the bundled stores' shipped credentials, which a real install refuses.
    await Bun.write(
      file,
      JSON.stringify({ allowInsecureDefaultCredentials: true, ...(values as object) }),
    );
    run(['helm', 'lint', CHART, '-f', file]);
    const out = run(['helm', 'template', 'obs', CHART, '-f', file]);
    return (Bun.YAML.parse(out) as (Manifest | null)[]).filter((m) => m !== null) as Manifest[];
  }

  it("refuses a new install that keeps a bundled store's shipped credentials", () => {
    const template = (...sets: string[]) =>
      Bun.spawnSync(['helm', 'template', 'obs', CHART, ...sets.flatMap((s) => ['--set', s])], {
        cwd: root,
      });
    const password = 'timescaledb.auth.password=not-the-default';
    const secret = 'objectStore.auth.secretAccessKey=0123456789abcdef0123';

    const defaults = template();
    expect(defaults.exitCode).not.toBe(0);
    expect(defaults.stderr.toString()).toContain('timescaledb.auth.password');

    const storeOnly = template(password);
    expect(storeOnly.exitCode).not.toBe(0);
    expect(storeOnly.stderr.toString()).toContain('objectStore.auth.secretAccessKey');

    expect(template(password, secret).exitCode).toBe(0);
    // An existing release must still be able to upgrade.
    expect(
      Bun.spawnSync(['helm', 'template', 'obs', CHART, '--is-upgrade'], { cwd: root }).exitCode,
    ).toBe(0);
  });

  /** Env per service, with every secretKeyRef resolved as the kubelet would. */
  function environments(manifests: Manifest[], operatorSecrets: Record<string, Env> = {}) {
    const secrets: Record<string, Env> = { ...operatorSecrets };
    for (const m of manifests) {
      if (m.kind === 'Secret') {
        secrets[m.metadata.name] = m.stringData ?? {};
      }
    }
    const services: Services = {};
    for (const m of manifests) {
      if (m.kind !== 'Deployment' && m.kind !== 'Job') {
        continue;
      }
      const container = m.spec.template.spec.containers[0] as { env: EnvVar[] };
      const names = container.env.map((e) => e.name);
      expect(new Set(names).size).toBe(names.length);
      const env: Env = {};
      for (const { name, value, valueFrom } of container.env) {
        if (!valueFrom) {
          // A credential must never be a literal in the pod spec.
          expect({ literal: SECRET.test(name) || name === 'DATABASE_URL', name }).toEqual({
            literal: false,
            name,
          });
          env[name] = value ?? '';
          continue;
        }
        const ref = valueFrom.secretKeyRef;
        const found = secrets[ref.name]?.[ref.key];
        if (found === undefined && !ref.optional) {
          throw new Error(`${m.metadata.name}: ${name} needs ${ref.name}/${ref.key}`);
        }
        if (found !== undefined) {
          env[name] = found;
        }
      }
      services[m.metadata.labels['app.kubernetes.io/component'] as string] = env;
    }
    return services;
  }

  const hookOf = (manifests: Manifest[]) =>
    manifests.find((m) => m.kind === 'Job')?.metadata.annotations?.['helm.sh/hook'];

  it('default values: web and ingest boot, and github-app is off', async () => {
    const manifests = await render('defaults', {});
    const services = environments(manifests);
    expect(Object.keys(services).sort()).toEqual(['ingest', 'migrations', 'web']);
    loadConfig('web', services.web as Env);
    loadConfig('ingest', services.ingest as Env);
    // The bundled database is created by the same install.
    expect(hookOf(manifests)).toBe('post-install,pre-upgrade');
  });

  it('chart-managed secrets: every service boots, on the port its Service targets', async () => {
    const manifests = await render('full', {
      githubApp: { port: 4401 },
      ingest: { port: 4400 },
      mcp: { ...MCP, port: 5500 },
      secrets: APP_SECRETS,
      timescaledb: { auth: { password: 'p@ss:w/#?x y' } },
    });
    const services = environments(manifests);
    checkServices(services, ['web', 'ingest', 'github-app', 'mcp']);
    expect(loadConfig('ingest', services.ingest as Env).port).toBe(4400);
    expect(loadConfig('github-app', services['github-app'] as Env).port).toBe(4401);
    expect(loadConfig('mcp', services.mcp as Env).port).toBe(5500);
    expect(services.web?.APP_BASE_URL).toBe(MCP.webPublicUrl);
    const url = new URL(services.migrations?.DATABASE_URL as string);
    expect(decodeURIComponent(url.password)).toBe('p@ss:w/#?x y');
    expect(url.hostname).toBe('obs-ai-agents-observability-postgres');
  });

  it('existing secrets and an external database: every service boots', async () => {
    const manifests = await render('existing', {
      externalDatabase: { existingSecret: 'db', existingSecretKey: 'uri' },
      externalS3: { endpoint: 'https://s3.example.com', existingSecret: 's3' },
      githubApp: { enabled: true },
      mcp: MCP,
      objectStore: { enabled: false },
      secrets: { secretName: 'mine', useExistingSecret: true },
      timescaledb: { enabled: false },
    });
    const services = environments(manifests, {
      db: { uri: 'postgresql://u:p@db.example.com:5432/app' },
      // Every key values.yaml documents for this Secret.
      mine: {
        ADMIN_SECRET: 'admin',
        GITHUB_APP_ID: '1',
        GITHUB_APP_PRIVATE_KEY: appKey,
        GITHUB_APP_WEBHOOK_SECRET: 'whsecret',
        GITHUB_HOST: 'github.com',
        GITHUB_OAUTH_CLIENT_ID: 'id',
        GITHUB_OAUTH_CLIENT_SECRET: 'secret',
        JWT_ED25519_PRIVATE_KEY: webPrivate,
        JWT_ED25519_PUBLIC_KEY: webPublic,
        MCP_HMAC_KEY: 'k'.repeat(32),
        MCP_JWT_ED25519_PRIVATE_KEY: mcpPrivate,
        MCP_JWT_ED25519_PUBLIC_KEY: mcpPublic,
      },
      s3: { S3_ACCESS_KEY_ID: 'AKIA', S3_SECRET_ACCESS_KEY: 'secret' },
    });
    checkServices(services, ['web', 'ingest', 'github-app', 'mcp']);
    expect(services.ingest?.ADMIN_SECRET).toBe('admin');
    expect(hookOf(manifests)).toBe('pre-install,pre-upgrade');
  });

  it('a hook references nothing the chart creates later', async () => {
    for (const [name, values] of Object.entries({
      bundled: {},
      external: {
        externalDatabase: { url: 'postgresql://u:p@db:5432/app' },
        timescaledb: { enabled: false },
      },
    })) {
      const manifests = await render(`hook-${name}`, values);
      const job = manifests.find((m) => m.kind === 'Job') as Manifest;
      const pod = job.spec.template.spec;
      expect(pod.serviceAccountName).toBeUndefined();
      const ref = pod.containers[0].env[0].valueFrom.secretKeyRef;
      const secret = manifests.find((m) => m.kind === 'Secret' && m.metadata.name === ref.name);
      expect(secret?.metadata.annotations?.['helm.sh/hook']).toBe(
        job.metadata.annotations?.['helm.sh/hook'] as string,
      );
    }
  });

  it('every ingress is an allowlist, except web', async () => {
    const manifests = await render('ingress', {
      githubAppIngress: { enabled: true },
      ingestIngress: { enabled: true },
      mcp: MCP,
      mcpIngress: { enabled: true },
      secrets: APP_SECRETS,
    });
    const ingresses = manifests.filter((m) => m.kind === 'Ingress');
    expect(ingresses.map((m) => m.metadata.labels['app.kubernetes.io/component']).sort()).toEqual([
      'github-app',
      'ingest',
      'mcp',
    ]);
    for (const { spec } of ingresses) {
      for (const { path } of spec.rules[0].http.paths) {
        expect(path).not.toMatch(/^\/?$|metrics|readyz|admin/);
      }
    }
  });
});
