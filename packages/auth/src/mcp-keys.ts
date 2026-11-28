import type { CryptoKey, JWK } from 'jose';
import {
  calculateJwkThumbprint,
  decodeProtectedHeader,
  exportJWK,
  importPKCS8,
  importSPKI,
  jwtVerify,
  SignJWT,
} from 'jose';

/**
 * MCP token keys. A SEPARATE Ed25519 keypair from the web one in `keys.ts`.
 *
 * Unlike `keys.ts`, nothing here reads `process.env`: each app's `loadConfig()`
 * owns the env and passes PEM strings in. Nothing is cached at module level, so
 * a web token key and an MCP key can never be confused through shared state.
 *
 * Web's `verifyAccessToken` never sees these keys; an MCP token fails there on
 * signature (different key) and on `kind`. The reverse direction is enforced by
 * `verifyMcpAccessJwt` (kid, typ, iss, aud, kind).
 */

export const MCP_ACCESS_TOKEN_TYP = 'at+jwt';
export const MCP_ACCESS_KIND = 'MCP_ACCESS';
export const MCP_ACCESS_TOKEN_TTL_S = 10 * 60;
export const MCP_CLOCK_SKEW_S = 30;

export type McpPublicKey = {
  /** RFC 7638 SHA-256 thumbprint of the public JWK. */
  kid: string;
  publicKey: CryptoKey;
  /** Public JWK with `kid`, `alg` and `use` set, ready for a JWKS document. */
  jwk: JWK & { kid: string };
};

export type McpKeyPair = McpPublicKey & {
  /** Absent when only a public PEM was supplied (verify-only holders). */
  privateKey?: CryptoKey;
};

function normalizePem(pem: string): string {
  return pem.replaceAll('\\n', '\n').trim();
}

/** Import one SPKI public PEM and derive its `kid` and JWKS entry. */
export async function loadPublicKey(publicPem: string): Promise<McpPublicKey> {
  if (!publicPem?.trim()) {
    throw new Error('MCP public key PEM is empty');
  }
  const publicKey = await importSPKI(normalizePem(publicPem), 'EdDSA', { extractable: true });
  const raw = await exportJWK(publicKey);
  const kid = await calculateJwkThumbprint(raw, 'sha256');
  return { jwk: { ...raw, alg: 'EdDSA', kid, use: 'sig' }, kid, publicKey };
}

/**
 * Load the MCP keypair from PEM strings (PKCS8 private, SPKI public).
 * `privatePem` may be omitted by verify-only callers. When both are given they
 * must belong together, so a mismatched pair fails at boot, not at first sign.
 */
export async function loadKeyPair(input: {
  privatePem?: string;
  publicPem: string;
}): Promise<McpKeyPair> {
  const pub = await loadPublicKey(input.publicPem);
  if (!input.privatePem?.trim()) {
    return pub;
  }
  const privateKey = await importPKCS8(normalizePem(input.privatePem), 'EdDSA');
  const probe = await new SignJWT({}).setProtectedHeader({ alg: 'EdDSA' }).sign(privateKey);
  try {
    await jwtVerify(probe, pub.publicKey, { algorithms: ['EdDSA'] });
  } catch {
    throw new Error('MCP private and public key do not form a pair');
  }
  return { ...pub, privateKey };
}

export type McpAccessClaims = {
  iss: string;
  sub: string;
  /** Canonical resource URL (RFC 8707). */
  aud: string;
  client_id: string;
  scope: string;
  /** Refresh-token family id. */
  fam: string;
  jti?: string;
  /** Seconds since epoch; defaults to now. */
  now?: number;
  ttlSeconds?: number;
};

export async function signMcpAccessToken(
  pair: McpKeyPair,
  claims: McpAccessClaims,
): Promise<{ token: string; jti: string; expiresAt: number }> {
  if (!pair.privateKey) {
    throw new Error('MCP key pair has no private key');
  }
  const iat = claims.now ?? Math.floor(Date.now() / 1000);
  const exp = iat + (claims.ttlSeconds ?? MCP_ACCESS_TOKEN_TTL_S);
  const jti = claims.jti ?? crypto.randomUUID();
  const token = await new SignJWT({
    client_id: claims.client_id,
    fam: claims.fam,
    kind: MCP_ACCESS_KIND,
    scope: claims.scope,
  })
    .setProtectedHeader({ alg: 'EdDSA', kid: pair.kid, typ: MCP_ACCESS_TOKEN_TYP })
    .setIssuer(claims.iss)
    .setSubject(claims.sub)
    .setAudience(claims.aud)
    .setIssuedAt(iat)
    .setNotBefore(iat)
    .setExpirationTime(exp)
    .setJti(jti)
    .sign(pair.privateKey);
  return { expiresAt: exp, jti, token };
}

export type McpAccessTokenPayload = {
  userId: string;
  jti: string;
  clientId: string;
  scope: string;
  scopes: string[];
  familyId: string;
  kid: string;
  exp: number;
};

/**
 * Cryptographic and claim checks for an MCP access token. The caller still owns
 * the revocation/user query (design 1.7). `keys` is the current key plus any
 * retired public keys still published in JWKS.
 */
export async function verifyMcpAccessJwt(
  token: string,
  opts: {
    keys: readonly McpPublicKey[];
    issuer: string;
    audience: string;
    /** Seconds since epoch, for tests. */
    now?: number;
  },
): Promise<McpAccessTokenPayload> {
  const header = decodeProtectedHeader(token);
  if (header.alg !== 'EdDSA') {
    throw new Error('Unexpected token alg');
  }
  if (header.typ !== MCP_ACCESS_TOKEN_TYP) {
    throw new Error('Unexpected token typ');
  }
  if (typeof header.kid !== 'string' || header.kid === '') {
    throw new Error('Token missing kid');
  }
  const key = opts.keys.find((k) => k.kid === header.kid);
  if (!key) {
    throw new Error('Unknown kid');
  }

  const { payload } = await jwtVerify(token, key.publicKey, {
    algorithms: ['EdDSA'],
    audience: opts.audience,
    clockTolerance: MCP_CLOCK_SKEW_S,
    ...(opts.now === undefined ? {} : { currentDate: new Date(opts.now * 1000) }),
    issuer: opts.issuer,
    requiredClaims: ['exp', 'iat', 'nbf', 'jti', 'sub', 'iss', 'aud'],
    typ: MCP_ACCESS_TOKEN_TYP,
  });

  if (payload.kind !== MCP_ACCESS_KIND) {
    throw new Error('Token is not an MCP access token');
  }
  if (
    typeof payload.sub !== 'string' ||
    typeof payload.jti !== 'string' ||
    typeof payload.client_id !== 'string' ||
    typeof payload.scope !== 'string' ||
    typeof payload.fam !== 'string' ||
    typeof payload.exp !== 'number'
  ) {
    throw new Error('Token has malformed claims');
  }
  return {
    clientId: payload.client_id,
    exp: payload.exp,
    familyId: payload.fam,
    jti: payload.jti,
    kid: key.kid,
    scope: payload.scope,
    scopes: payload.scope.split(' ').filter(Boolean),
    userId: payload.sub,
  };
}

/** The `/.well-known/jwks.json` document for the current and retired keys. */
export function buildJwks(keys: readonly McpPublicKey[]): { keys: JWK[] } {
  return { keys: keys.map((k) => k.jwk) };
}
