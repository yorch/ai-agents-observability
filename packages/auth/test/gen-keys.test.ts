import { importPKCS8, importSPKI, jwtVerify, SignJWT } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';

import {
  envFileFromArgs,
  generateHmacKey,
  generateKeypairPem,
  upsertEnv,
  upsertMcpHmacEnv,
} from '../src/gen-keys';
import { getPrivateKey, getPublicKey, resetKeys } from '../src/keys';

describe('envFileFromArgs', () => {
  it('defaults to the local development env file', () => {
    expect(envFileFromArgs(['bun', 'gen-keys.ts'])).toBe('.env');
  });

  it('accepts a production env file', () => {
    expect(envFileFromArgs(['bun', 'gen-keys.ts', '--env-file=.env.production'])).toBe(
      '.env.production',
    );
  });
});

describe('generateKeypairPem', () => {
  it('emits PKCS8 private + SPKI public PEM', async () => {
    const { privatePem, publicPem } = generateKeypairPem();
    expect(privatePem).toMatch(/^-----BEGIN PRIVATE KEY-----/);
    expect(privatePem.trimEnd()).toMatch(/-----END PRIVATE KEY-----$/);
    expect(publicPem).toMatch(/^-----BEGIN PUBLIC KEY-----/);
    expect(publicPem.trimEnd()).toMatch(/-----END PUBLIC KEY-----$/);
  });

  it('produces keys that import as EdDSA and sign/verify (the keys.ts contract)', async () => {
    const { privatePem, publicPem } = generateKeypairPem();
    const priv = await importPKCS8(privatePem, 'EdDSA');
    const pub = await importSPKI(publicPem, 'EdDSA');

    const jwt = await new SignJWT({ sub: 'u1' }).setProtectedHeader({ alg: 'EdDSA' }).sign(priv);
    // verifying with the public key proves it's the matching half of the pair
    const { payload } = await jwtVerify(jwt, pub);
    expect(payload.sub).toBe('u1');
  });

  it('generates a distinct keypair each call', () => {
    const a = generateKeypairPem();
    const b = generateKeypairPem();
    expect(a.privatePem).not.toBe(b.privatePem);
  });
});

const originalPrivateKey = process.env.JWT_ED25519_PRIVATE_KEY;
const originalPublicKey = process.env.JWT_ED25519_PUBLIC_KEY;

afterEach(() => {
  resetKeys();
  if (originalPrivateKey === undefined) {
    delete process.env.JWT_ED25519_PRIVATE_KEY;
  } else {
    process.env.JWT_ED25519_PRIVATE_KEY = originalPrivateKey;
  }
  if (originalPublicKey === undefined) {
    delete process.env.JWT_ED25519_PUBLIC_KEY;
  } else {
    process.env.JWT_ED25519_PUBLIC_KEY = originalPublicKey;
  }
});

describe('key environment loading', () => {
  async function expectEnvKeysToRoundTrip(): Promise<void> {
    const jwt = await new SignJWT({ sub: 'u1' })
      .setProtectedHeader({ alg: 'EdDSA' })
      .sign(await getPrivateKey());
    const { payload } = await jwtVerify(jwt, await getPublicKey());
    expect(payload.sub).toBe('u1');
  }

  it('imports keys whose PEM newlines are escaped', async () => {
    const { privatePem, publicPem } = generateKeypairPem();
    process.env.JWT_ED25519_PRIVATE_KEY = privatePem.trimEnd().replaceAll('\n', '\\n');
    process.env.JWT_ED25519_PUBLIC_KEY = publicPem.trimEnd().replaceAll('\n', '\\n');

    await expectEnvKeysToRoundTrip();
  });

  it('continues to import keys with real PEM newlines', async () => {
    const { privatePem, publicPem } = generateKeypairPem();
    process.env.JWT_ED25519_PRIVATE_KEY = privatePem;
    process.env.JWT_ED25519_PUBLIC_KEY = publicPem;

    await expectEnvKeysToRoundTrip();
  });
});

const KEYS = {
  privatePem: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n',
  publicPem: '-----BEGIN PUBLIC KEY-----\nBBBB\n-----END PUBLIC KEY-----\n',
};

function hasBothVars(content: string): boolean {
  return (
    /^JWT_ED25519_PRIVATE_KEY=-----BEGIN PRIVATE KEY-----\\n/m.test(content) &&
    /^JWT_ED25519_PUBLIC_KEY=-----BEGIN PUBLIC KEY-----\\n/m.test(content)
  );
}

describe('upsertEnv', () => {
  it('appends both vars as unquoted single-line values with escaped newlines', () => {
    const out = upsertEnv('PORT=3000\n', KEYS, { force: false });
    expect(out).not.toBeNull();
    expect(hasBothVars(out as string)).toBe(true);
    expect(out).toContain('PORT=3000'); // preserves existing content
    expect(out).toContain(
      'JWT_ED25519_PRIVATE_KEY=-----BEGIN PRIVATE KEY-----\\nAAAA\\n-----END PRIVATE KEY-----',
    );
  });

  it('normalizes a legacy CRLF multiline pair without rotating it', () => {
    const legacy = [
      'PORT=3000',
      'JWT_ED25519_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----',
      'AAAA',
      '-----END PRIVATE KEY-----"',
      'JWT_ED25519_PUBLIC_KEY="-----BEGIN PUBLIC KEY-----',
      'BBBB',
      '-----END PUBLIC KEY-----"',
      '',
    ].join('\r\n');
    const out = upsertEnv(
      legacy,
      {
        privatePem: '-----BEGIN PRIVATE KEY-----\nCCCC\n-----END PRIVATE KEY-----\n',
        publicPem: '-----BEGIN PUBLIC KEY-----\nDDDD\n-----END PUBLIC KEY-----\n',
      },
      { force: false },
    );

    expect(out).toContain(
      'JWT_ED25519_PRIVATE_KEY=-----BEGIN PRIVATE KEY-----\\nAAAA\\n-----END PRIVATE KEY-----',
    );
    expect(out).toContain(
      'JWT_ED25519_PUBLIC_KEY=-----BEGIN PUBLIC KEY-----\\nBBBB\\n-----END PUBLIC KEY-----',
    );
    expect(out).not.toContain('CCCC');
    expect(out).not.toContain('DDDD');
  });

  it('replaces a partial pair without leaving duplicate assignments', () => {
    const out = upsertEnv(
      'JWT_ED25519_PRIVATE_KEY=-----BEGIN PRIVATE KEY-----\\nOLD\\n-----END PRIVATE KEY-----\n',
      KEYS,
      { force: false },
    );

    expect(out?.match(/^JWT_ED25519_PRIVATE_KEY=/gm)).toHaveLength(1);
    expect(out?.match(/^JWT_ED25519_PUBLIC_KEY=/gm)).toHaveLength(1);
    expect(out).not.toContain('OLD');
    expect(hasBothVars(out as string)).toBe(true);
  });

  it('treats commented-out placeholders as absent and appends', () => {
    const out = upsertEnv('# JWT_ED25519_PRIVATE_KEY=\n# JWT_ED25519_PUBLIC_KEY=\n', KEYS, {
      force: false,
    });
    expect(out).not.toBeNull();
    expect(hasBothVars(out as string)).toBe(true);
  });

  it('treats a blank value followed by a comment as unset and replaces the placeholder', () => {
    const content = [
      'JWT_ED25519_PRIVATE_KEY=   # @required',
      'JWT_ED25519_PUBLIC_KEY=',
      'OTHER=1',
      '',
    ].join('\r\n');
    const result = upsertEnv(content, generateKeypairPem(), { force: false });
    expect(result?.match(/^JWT_ED25519_PRIVATE_KEY=/gm)).toHaveLength(1);
    expect(result?.match(/^JWT_ED25519_PUBLIC_KEY=/gm)).toHaveLength(1);
    expect(result).toMatch(/^JWT_ED25519_PRIVATE_KEY=-----BEGIN PRIVATE KEY-----/m);
    expect(result).toContain('OTHER=1');
  });

  it('treats `""` placeholders as unset, with or without a comment', () => {
    const content = [
      'JWT_ED25519_PRIVATE_KEY=""   # @required',
      'JWT_ED25519_PUBLIC_KEY=""',
      'OTHER="-----END PRIVATE KEY-----"',
      '',
    ].join('\n');
    const result = upsertEnv(content, generateKeypairPem(), { force: false });
    expect(result?.match(/^JWT_ED25519_PRIVATE_KEY=/gm)).toHaveLength(1);
    expect(result?.match(/^JWT_ED25519_PUBLIC_KEY=/gm)).toHaveLength(1);
    expect(result).toMatch(/^JWT_ED25519_PRIVATE_KEY=-----BEGIN PRIVATE KEY-----/m);
    expect(result).toMatch(/^OTHER="-----END PRIVATE KEY-----"$/m);
    expect(result).not.toContain('@required');
  });

  it('leaves no stray comment when replacing a half-filled pair', () => {
    const content = 'JWT_ED25519_PRIVATE_KEY=""  # @required\nJWT_ED25519_PUBLIC_KEY=old\n';
    const result = upsertEnv(content, generateKeypairPem(), { force: false });
    expect(result).not.toContain('@required');
    expect(result).not.toContain('=old');
  });

  it('returns null when keys already set and not forced', () => {
    const existing = upsertEnv('', KEYS, { force: false }) as string;
    expect(upsertEnv(existing, KEYS, { force: false })).toBeNull();
  });

  it('replaces the existing block (no duplicates) when forced', () => {
    const first = upsertEnv('', KEYS, { force: false }) as string;
    const next = {
      privatePem: '-----BEGIN PRIVATE KEY-----\nCCCC\n-----END PRIVATE KEY-----\n',
      publicPem: '-----BEGIN PUBLIC KEY-----\nDDDD\n-----END PUBLIC KEY-----\n',
    };
    const forced = upsertEnv(first, next, { force: true }) as string;
    expect(forced).not.toBeNull();
    // exactly one definition of each var remains
    expect(forced.match(/^JWT_ED25519_PRIVATE_KEY=/gm)).toHaveLength(1);
    expect(forced.match(/^JWT_ED25519_PUBLIC_KEY=/gm)).toHaveLength(1);
    expect(forced).toContain('CCCC');
    expect(forced).not.toContain('AAAA');
  });
});

describe('MCP_HMAC_KEY', () => {
  it('fills a blank placeholder that has no trailing newline', () => {
    const result = upsertMcpHmacEnv('A=1\nMCP_HMAC_KEY=""  # @min=32', 'k'.repeat(64), {
      force: false,
    });
    expect(result?.match(/^MCP_HMAC_KEY=.*$/gm)).toEqual([`MCP_HMAC_KEY=${'k'.repeat(64)}`]);
    expect(result).toMatch(/^A=1$/m);
  });

  it('generates a 64-hex-character secret (apps/mcp needs 32+)', () => {
    expect(generateHmacKey()).toMatch(/^[0-9a-f]{64}$/);
    expect(generateHmacKey()).not.toBe(generateHmacKey());
  });

  it('adds it once, ignores a commented placeholder, and rotates only with force', () => {
    const k1 = 'a'.repeat(64);
    const k2 = 'b'.repeat(64);
    const added = upsertMcpHmacEnv('# MCP_HMAC_KEY=\nFOO=1\n', k1, { force: false });
    expect(added).toContain(`MCP_HMAC_KEY=${k1}`);
    expect(upsertMcpHmacEnv(added ?? '', k2, { force: false })).toBeNull();
    const rotated = upsertMcpHmacEnv(added ?? '', k2, { force: true }) ?? '';
    expect(rotated).toContain(`MCP_HMAC_KEY=${k2}`);
    expect(rotated).not.toContain(k1);
  });
});
