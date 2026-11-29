import { loadKeyPair, type McpKeyPair } from '@ai-agents-observability/auth/server';
import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose';
import { sha256Base64Url } from '../src/crypto';
import type { TokenDeps } from '../src/tokens';
import { FakeDb } from './fake-db';

export const ISSUER = 'https://mcp.example.com';
export const RESOURCE = 'https://mcp.example.com/mcp';
export const USER_ID = '11111111-1111-4111-8111-111111111111';
export const CLIENT_REDIRECT = 'https://app.example.com/callback';

export async function makeKeyPair(): Promise<McpKeyPair> {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true });
  return loadKeyPair({
    privatePem: await exportPKCS8(privateKey),
    publicPem: await exportSPKI(publicKey),
  });
}

export const VERIFIER = 'a'.repeat(43);
export async function challengeFor(verifier = VERIFIER): Promise<string> {
  return sha256Base64Url(verifier);
}

export type World = {
  db: FakeDb;
  keyPair: McpKeyPair;
  deps: TokenDeps;
  clientId: string;
  clock: { now: Date };
};

/** A database with one active user and one https public client. */
export async function makeWorld(
  opts: { redirectUris?: string[]; grantTypes?: string[]; scope?: string | null } = {},
): Promise<World> {
  const db = new FakeDb();
  const keyPair = await makeKeyPair();
  db.rows('user').push({ deactivatedAt: null, id: USER_ID, orgRole: 'MEMBER' });
  const client = await db.oAuthClient.create({
    data: {
      clientName: 'Test App',
      grantTypes: opts.grantTypes ?? ['authorization_code', 'refresh_token'],
      redirectUris: opts.redirectUris ?? [CLIENT_REDIRECT],
      scope: opts.scope ?? null,
    },
  });
  const clock = { now: new Date('2026-01-01T00:00:00Z') };
  const world: World = {
    clientId: client.id as string,
    clock,
    db,
    deps: { githubAllowedOrgSet: false, issuer: ISSUER, keyPair, resource: RESOURCE },
    keyPair,
  };
  Object.defineProperty(world.deps, 'now', { enumerable: true, get: () => clock.now });
  return world;
}

export function advance(world: World, ms: number): void {
  world.clock.now = new Date(world.clock.now.getTime() + ms);
}

/** Drive authorize -> approve -> exchange and return the first token response. */
export async function issueFirstTokens(
  world: World,
  opts: { scope?: string; redirectUri?: string } = {},
) {
  const { approveAuthorizationRequest, startAuthorization } = await import('../src/authorize');
  const { exchangeAuthorizationCode } = await import('../src/tokens');
  const redirectUri = opts.redirectUri ?? CLIENT_REDIRECT;
  const started = await startAuthorization(
    world.db.asDb(),
    {
      client_id: world.clientId,
      code_challenge: await challengeFor(),
      code_challenge_method: 'S256',
      redirect_uri: redirectUri,
      resource: RESOURCE,
      response_type: 'code',
      scope: opts.scope ?? 'me:read',
      state: 's1',
    },
    { issuer: ISSUER, now: world.clock.now, resource: RESOURCE },
  );
  if (started.kind !== 'ok') {
    throw new Error(`authorize failed: ${JSON.stringify(started)}`);
  }
  const approved = await approveAuthorizationRequest(world.db.asDb(), {
    consentNonce: started.consentNonce,
    grantedScopes: started.scopes,
    issuer: ISSUER,
    now: world.clock.now,
    requestId: started.requestId,
    userId: USER_ID,
  });
  const tokens = await exchangeAuthorizationCode(world.db.asDb(), world.deps, {
    clientId: world.clientId,
    code: approved.code,
    codeVerifier: VERIFIER,
    redirectUri: started.redirectUri,
    resource: RESOURCE,
  });
  return { approved, started, tokens: tokens as typeof tokens & { refresh_token: string } };
}
