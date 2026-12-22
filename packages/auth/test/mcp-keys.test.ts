import { readFileSync } from 'node:fs';
import type { CryptoKey } from 'jose';
import { generateKeyPair, SignJWT } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';

import { generateKeypairPem, upsertEnv, upsertMcpEnv } from '../src/gen-keys';
import { setKeysForTesting } from '../src/keys';
import {
  buildJwks,
  loadKeyPair,
  loadPublicKey,
  type McpKeyPair,
  signMcpAccessToken,
  verifyMcpAccessJwt,
} from '../src/mcp-keys';
import { issueAccessToken, verifyAccessToken } from '../src/tokens';

const ISS = 'https://mcp.example.com';
const AUD = 'https://mcp.example.com/mcp';
const claims = {
  aud: AUD,
  client_id: 'client-1',
  fam: 'fam-1',
  iss: ISS,
  scope: 'runs:read sessions:read',
  sub: 'user-1',
};

let mcp: McpKeyPair;
let other: McpKeyPair;

beforeAll(async () => {
  mcp = await loadKeyPair(generateKeypairPem());
  other = await loadKeyPair(generateKeypairPem());
  // Web keypair, wired the way production does it (a separate pair).
  const web = await generateKeyPair('EdDSA', { extractable: true });
  setKeysForTesting(web.privateKey, web.publicKey);
});

const verifyOpts = () => ({ audience: AUD, issuer: ISS, keys: [mcp] });

describe('loadKeyPair', () => {
  it('derives a stable RFC 7638 kid and a JWKS entry', async () => {
    const { privatePem, publicPem } = generateKeypairPem();
    const a = await loadKeyPair({ privatePem, publicPem });
    const b = await loadKeyPair({ privatePem, publicPem });
    expect(a.kid).toBe(b.kid);
    expect(a.kid).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.jwk).toMatchObject({
      alg: 'EdDSA',
      crv: 'Ed25519',
      kid: a.kid,
      kty: 'OKP',
      use: 'sig',
    });
    expect(a.jwk).not.toHaveProperty('d');
    expect(buildJwks([a]).keys).toEqual([a.jwk]);
  });

  it('accepts \\n-escaped single-line PEMs', async () => {
    const { privatePem, publicPem } = generateKeypairPem();
    const pair = await loadKeyPair({
      privatePem: privatePem.trimEnd().replaceAll('\n', '\\n'),
      publicPem: publicPem.trimEnd().replaceAll('\n', '\\n'),
    });
    expect(pair.kid).toBe((await loadPublicKey(publicPem)).kid);
  });

  it('loads verify-only from a public PEM', async () => {
    const { publicPem } = generateKeypairPem();
    const pair = await loadKeyPair({ publicPem });
    expect(pair.privateKey).toBeUndefined();
    await expect(signMcpAccessToken(pair, claims)).rejects.toThrow(/no private key/);
  });

  it('rejects a mismatched pair and empty or garbage PEMs', async () => {
    await expect(
      loadKeyPair({
        privatePem: generateKeypairPem().privatePem,
        publicPem: generateKeypairPem().publicPem,
      }),
    ).rejects.toThrow(/do not form a pair/);
    await expect(loadKeyPair({ publicPem: '' })).rejects.toThrow();
    await expect(loadKeyPair({ publicPem: 'nope' })).rejects.toThrow();
  });
});

describe('verifyMcpAccessJwt', () => {
  it('round-trips a valid token', async () => {
    const { token, jti } = await signMcpAccessToken(mcp, claims);
    const out = await verifyMcpAccessJwt(token, verifyOpts());
    expect(out).toMatchObject({
      clientId: 'client-1',
      familyId: 'fam-1',
      jti,
      kid: mcp.kid,
      scopes: ['runs:read', 'sessions:read'],
      userId: 'user-1',
    });
  });

  it('accepts a token signed by a retired key still listed', async () => {
    const { token } = await signMcpAccessToken(other, claims);
    const out = await verifyMcpAccessJwt(token, { ...verifyOpts(), keys: [mcp, other] });
    expect(out.kid).toBe(other.kid);
  });

  it('rejects an unknown kid', async () => {
    const { token } = await signMcpAccessToken(other, claims);
    await expect(verifyMcpAccessJwt(token, verifyOpts())).rejects.toThrow(/Unknown kid/);
  });

  it('rejects wrong iss and wrong aud', async () => {
    const { token } = await signMcpAccessToken(mcp, claims);
    await expect(
      verifyMcpAccessJwt(token, { ...verifyOpts(), issuer: 'https://evil.example' }),
    ).rejects.toThrow();
    await expect(
      verifyMcpAccessJwt(token, { ...verifyOpts(), audience: `${AUD}/other` }),
    ).rejects.toThrow();
  });

  it('enforces exp with 30 s skew', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { token } = await signMcpAccessToken(mcp, { ...claims, now, ttlSeconds: 60 });
    await expect(
      verifyMcpAccessJwt(token, { ...verifyOpts(), now: now + 80 }),
    ).resolves.toBeTruthy();
    await expect(verifyMcpAccessJwt(token, { ...verifyOpts(), now: now + 100 })).rejects.toThrow();
  });

  it('enforces nbf with 30 s skew', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { token } = await signMcpAccessToken(mcp, { ...claims, now: now + 600 });
    await expect(verifyMcpAccessJwt(token, { ...verifyOpts(), now })).rejects.toThrow();
  });

  async function forged(header: Record<string, unknown>, payload: Record<string, unknown>) {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      aud: AUD,
      client_id: 'c',
      fam: 'f',
      iss: ISS,
      kind: 'MCP_ACCESS',
      scope: 'a',
      ...payload,
    })
      .setProtectedHeader({ alg: 'EdDSA', kid: mcp.kid, typ: 'at+jwt', ...header })
      .setSubject('u')
      .setJti('j')
      .setIssuedAt(now)
      .setNotBefore(now)
      .setExpirationTime(now + 300)
      .sign(mcp.privateKey as CryptoKey);
  }

  it('rejects wrong typ and missing kid even when correctly signed', async () => {
    await expect(
      verifyMcpAccessJwt(await forged({ typ: 'JWT' }, {}), verifyOpts()),
    ).rejects.toThrow(/typ/);
    await expect(
      verifyMcpAccessJwt(await forged({ kid: undefined }, {}), verifyOpts()),
    ).rejects.toThrow(/kid/);
  });

  it('rejects any kind other than MCP_ACCESS even when correctly signed', async () => {
    for (const kind of ['ACCESS', 'HOOK', 'REFRESH', undefined]) {
      await expect(verifyMcpAccessJwt(await forged({}, { kind }), verifyOpts())).rejects.toThrow(
        /not an MCP access token/,
      );
    }
  });
});

describe('cross-key rejection', () => {
  it('a web access token does not verify as an MCP token', async () => {
    const web = await issueAccessToken('user-1', 'session-1');
    await expect(verifyMcpAccessJwt(web, verifyOpts())).rejects.toThrow();
  });

  it('a web-signed token with an MCP-looking header still fails on signature', async () => {
    const web = await generateKeyPair('EdDSA');
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ client_id: 'c', fam: 'f', kind: 'MCP_ACCESS', scope: 'a' })
      .setProtectedHeader({ alg: 'EdDSA', kid: mcp.kid, typ: 'at+jwt' })
      .setIssuer(ISS)
      .setAudience(AUD)
      .setSubject('u')
      .setJti('j')
      .setIssuedAt(now)
      .setNotBefore(now)
      .setExpirationTime(now + 300)
      .sign(web.privateKey);
    await expect(verifyMcpAccessJwt(token, verifyOpts())).rejects.toThrow();
  });

  it('an MCP token does not verify as a web access token', async () => {
    const { token } = await signMcpAccessToken(mcp, claims);
    await expect(verifyAccessToken(token)).rejects.toThrow();
  });
});

describe('gen-keys MCP pair', () => {
  it('upsertMcpEnv writes MCP_JWT_ED25519_* and leaves the web pair alone', async () => {
    const web = generateKeypairPem();
    const m = generateKeypairPem();
    const withWeb = upsertEnv('', web, { force: false }) as string;
    const both = upsertMcpEnv(withWeb, m, { force: false }) as string;
    expect(both).toContain('\nJWT_ED25519_PRIVATE_KEY=');
    expect(both).toContain('MCP_JWT_ED25519_PRIVATE_KEY=');
    expect(both).toContain('MCP_JWT_ED25519_PUBLIC_KEY=');
    // Neither upsert mistakes the other pair's vars for its own (name overlap).
    expect(upsertEnv(both, generateKeypairPem(), { force: false })).toBeNull();
    expect(upsertMcpEnv(both, generateKeypairPem(), { force: false })).toBeNull();
    const line = (name: string) => both.match(new RegExp(`^${name}=(.+)$`, 'm'))?.[1] as string;
    const pair = await loadKeyPair({
      privatePem: line('MCP_JWT_ED25519_PRIVATE_KEY'),
      publicPem: line('MCP_JWT_ED25519_PUBLIC_KEY'),
    });
    expect(pair.kid).toBe((await loadPublicKey(m.publicPem)).kid);
    expect(pair.kid).not.toBe((await loadPublicKey(web.publicPem)).kid);
  });

  it('adds the MCP pair to an env that only has the web pair, without rotating web', () => {
    const web = generateKeypairPem();
    const withWeb = upsertEnv('', web, { force: false }) as string;
    const both = upsertMcpEnv(withWeb, generateKeypairPem(), { force: false }) as string;
    expect(both.startsWith(withWeb.trimEnd())).toBe(true);
  });

  it('force on the MCP pair does not rotate the web pair', () => {
    const web = generateKeypairPem();
    const withWeb = upsertEnv('', web, { force: false }) as string;
    const first = upsertMcpEnv(withWeb, generateKeypairPem(), { force: false }) as string;
    const forced = upsertMcpEnv(first, generateKeypairPem(), { force: true }) as string;
    expect(forced).not.toBe(first);
    const webLine = (s: string) => s.match(/^JWT_ED25519_PRIVATE_KEY=.+$/m)?.[0];
    expect(webLine(forced)).toBe(webLine(first));
    expect(forced.match(/^MCP_JWT_ED25519_PRIVATE_KEY=/gm)).toHaveLength(1);
  });
});

describe('./server export', () => {
  it('does not pull keychain/keytar and exposes the MCP API', async () => {
    const src = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/from '\.\/keychain'|from 'keytar'/);
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(pkg.exports['./server']).toBe('./src/server.ts');
    const mod = await import('../src/server');
    expect(typeof mod.loadKeyPair).toBe('function');
    expect(typeof mod.verifyMcpAccessJwt).toBe('function');
    expect(typeof mod.verifyAccessToken).toBe('function');
    expect('saveToken' in mod).toBe(false);
  });
});
