import { issueAccessToken, setKeysForTesting } from '@ai-agents-observability/auth/server';
import { ALL_TOOLS, SCOPES } from '@ai-agents-observability/schemas';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { resetLastUsedThrottle } from '../../src/auth';
import { ISSUER, RESOURCE } from '../oauth/harness';
import { ACCEPT, CLIENT_2, ORIGIN_OK, readRpc, resultOf } from '../server/harness';
import {
  ARGS,
  makeSecurityHarness,
  openSession,
  PEOPLE,
  REACHED,
  type SecurityHarness,
  type Session,
  scopeString,
} from './fixtures';

const PRM = `${ISSUER}/.well-known/oauth-protected-resource/mcp`;
const ALL = scopeString(SCOPES);

let h: SecurityHarness;
let alice: Session; // admin
let bob: Session; // member

beforeAll(async () => {
  h = await makeSecurityHarness({
    config: { mcp_rate_unauth_mcp_per_min_ip: 20 },
    dropAccess: true,
  });
});

beforeEach(async () => {
  resetLastUsedThrottle();
  h.probe.calls.length = 0;
  alice = await openSession(h, PEOPLE.admin.id, ALL);
  bob = await openSession(h, PEOPLE.member.id, 'me:read');
});

/** Parse a `WWW-Authenticate: Bearer k="v", ...` header. */
function challenge(res: Response): Record<string, string> {
  const header = res.headers.get('www-authenticate') ?? '';
  expect(header).toMatch(/^Bearer /);
  const out: Record<string, string> = {};
  for (const m of header.slice('Bearer '.length).matchAll(/([a-z_]+)="((?:[^"\\]|\\.)*)"/g)) {
    out[m[1] as string] = (m[2] as string).replaceAll('\\"', '"');
  }
  return out;
}

const rpc = (id: number, method: string, params: unknown = {}) => ({
  id,
  jsonrpc: '2.0',
  method,
  params,
});

describe('protocol version negotiation', () => {
  const init = (protocolVersion: unknown) =>
    h.post(
      rpc(1, 'initialize', {
        capabilities: {},
        clientInfo: { name: 't', version: '1' },
        protocolVersion,
      }),
      { ip: '198.51.100.1', token: alice.token },
    );

  it.each(['2025-11-25', '2025-06-18'])('accepts %s and echoes it', async (v) => {
    const res = await readRpc(await init(v));
    expect(res.status).toBe(200);
    expect(resultOf<{ protocolVersion: string }>(res).protocolVersion).toBe(v);
  });

  it.each(['2024-11-05', '2025-03-26', '1999-01-01', 'latest', '', 20251125, null, {}])(
    'answers an unsupported client version (%j) with OUR latest, never an older one',
    async (v) => {
      const res = await readRpc(await init(v));
      expect(res.status).toBeLessThan(500);
      if (res.status === 200) {
        expect(resultOf<{ protocolVersion: string }>(res).protocolVersion).toBe('2025-11-25');
      }
    },
  );

  it('advertises tools only (no resources, prompts, sampling, logging or completions)', async () => {
    const res = await readRpc(await init('2025-11-25'));
    const caps = resultOf<{ capabilities: Record<string, unknown> }>(res).capabilities;
    expect(Object.keys(caps)).toEqual(['tools']);
    expect(resultOf<{ instructions: string }>(res).instructions).toMatch(/untrusted/);
  });

  it('checks MCP-Protocol-Version after initialize on POST, GET and DELETE', async () => {
    for (const bad of ['2024-11-05', 'garbage', '2025-11-26']) {
      const post = await h.post(rpc(2, 'tools/list'), {
        headers: { 'MCP-Protocol-Version': bad },
        sessionId: alice.sessionId,
        token: alice.token,
      });
      expect(post.status, bad).toBe(400);
    }
    for (const method of ['GET', 'DELETE']) {
      const res = await h.request('/mcp', {
        headers: {
          Accept: ACCEPT,
          Authorization: `Bearer ${alice.token}`,
          'MCP-Protocol-Version': '2024-11-05',
          'Mcp-Session-Id': alice.sessionId,
        },
        method,
      });
      expect(res.status, method).toBe(400);
    }
    // absent header is allowed (clients may omit it), a supported one passes
    const ok = await h.post(rpc(2, 'tools/list'), {
      headers: { 'MCP-Protocol-Version': '2025-06-18' },
      sessionId: alice.sessionId,
      token: alice.token,
    });
    expect(ok.status).toBe(200);
  });

  it('does not echo a huge protocol-version header back', async () => {
    const res = await h.post(rpc(2, 'tools/list'), {
      headers: { 'MCP-Protocol-Version': `v${'A'.repeat(10_000)}` },
      sessionId: alice.sessionId,
      token: alice.token,
    });
    expect(res.status).toBe(400);
    expect((await res.text()).length).toBeLessThan(500);
  });

  it('initialize must not carry a session id, and a second initialize makes a new session', async () => {
    const res = await h.post(
      rpc(1, 'initialize', {
        capabilities: {},
        clientInfo: { name: 't', version: '1' },
        protocolVersion: '2025-11-25',
      }),
      { sessionId: alice.sessionId, token: alice.token },
    );
    expect(res.status).toBe(400);
    const a = await h.init(alice.token);
    const b = await h.init(alice.token);
    expect(a.sessionId).not.toBe(b.sessionId);
    expect(a.sessionId.length).toBeGreaterThanOrEqual(40);
  });
});

describe('framing: one HTTP request is exactly one JSON-RPC message', () => {
  const post = (raw: string, over: Record<string, string> = {}) =>
    h.post(null, { headers: over, raw, sessionId: alice.sessionId, token: alice.token });

  it('rejects batches, empty batches and batches smuggling a tool call', async () => {
    const call = rpc(5, 'tools/call', { arguments: {}, name: 'me_get_profile' });
    for (const body of [[call], [], [call, call], [[call]], [rpc(1, 'tools/list'), call]]) {
      const res = await post(JSON.stringify(body));
      expect(res.status, JSON.stringify(body).slice(0, 60)).toBe(400);
      const parsed = (await res.json()) as { error: { message: string } };
      expect(parsed.error.message).toMatch(/batch/i);
    }
    expect(h.probe.calls).toHaveLength(0);
  });

  it('rejects non-object and malformed bodies as 4xx, never 5xx', async () => {
    for (const raw of [
      '',
      '   ',
      'null',
      '123',
      '"str"',
      'true',
      '{',
      '[',
      '{"a":',
      '\u0000',
      '{}',
      '{"jsonrpc":"2.0"}',
    ]) {
      const res = await post(raw);
      expect(res.status, JSON.stringify(raw)).toBeGreaterThanOrEqual(400);
      expect(res.status, JSON.stringify(raw)).toBeLessThan(500);
    }
  });

  it('survives hostile JSON shapes without a 5xx', async () => {
    const deep = `${'['.repeat(5_000)}${']'.repeat(5_000)}`;
    const shapes = [
      '{"jsonrpc":"2.0","id":{"a":1},"method":"tools/list"}',
      '{"jsonrpc":"2.0","id":1,"method":5}',
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":"x"}',
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":{"a":1}}}',
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"me_get_profile","arguments":[1,2]}}',
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"__proto__","arguments":{"__proto__":{"x":1}}}}',
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"constructor"}}',
      `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"me_get_profile","arguments":{"a":${deep}}}}`,
    ];
    for (const raw of shapes) {
      const res = await post(raw);
      expect(res.status, raw.slice(0, 80)).toBeLessThan(500);
    }
    expect(h.probe.calls).toHaveLength(0);
    // prototype pollution did not happen
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  it('caps the body at 1 MiB, by declared length and by streamed length', async () => {
    const big = JSON.stringify(rpc(1, 'tools/list', { pad: 'x'.repeat(1024 * 1024 + 10) }));
    const streamed = await post(big);
    expect(streamed.status).toBe(413);
    const declared = await post('{}', { 'Content-Length': String(5 * 1024 * 1024) });
    expect(declared.status).toBe(413);
    const lying = await post(big, { 'Content-Length': '20' });
    expect(lying.status).toBe(413);
    // just under the cap is read
    const ok = await post(JSON.stringify(rpc(1, 'tools/list', { pad: 'x'.repeat(1000) })));
    expect(ok.status).toBe(200);
  });

  it('requires the right Accept and Content-Type (no silent downgrade)', async () => {
    const noAccept = await h.request('/mcp', {
      body: JSON.stringify(rpc(1, 'tools/list')),
      headers: {
        Authorization: `Bearer ${alice.token}`,
        'Content-Type': 'application/json',
        'Mcp-Session-Id': alice.sessionId,
      },
      method: 'POST',
    });
    expect(noAccept.status).toBe(406);
    const wrongType = await h.request('/mcp', {
      body: JSON.stringify(rpc(1, 'tools/list')),
      headers: {
        Accept: ACCEPT,
        Authorization: `Bearer ${alice.token}`,
        'Content-Type': 'text/plain',
        'Mcp-Session-Id': alice.sessionId,
      },
      method: 'POST',
    });
    expect(wrongType.status).toBe(415);
  });
});

describe('unsupported methods', () => {
  it.each(['PUT', 'PATCH', 'HEAD', 'PROPFIND'])(
    '%s is 405 with Allow, before authentication',
    async (method) => {
      const res = await h.request('/mcp', { method });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('GET, POST, DELETE, OPTIONS');
    },
  );

  it.each([
    'resources/list',
    'resources/read',
    'prompts/list',
    'prompts/get',
    'completion/complete',
    'logging/setLevel',
    'sampling/createMessage',
    'roots/list',
    'elicitation/create',
    'tasks/list',
    'does/not/exist',
  ])('JSON-RPC method %s is refused and runs nothing', async (method) => {
    const res = await readRpc(
      await h.post(rpc(7, method), { sessionId: alice.sessionId, token: alice.token }),
    );
    expect(res.status).toBeLessThan(500);
    expect(res.rpc?.error?.code ?? res.rpc?.result).toBeDefined();
    if (res.rpc?.error) {
      expect(res.rpc.error.code).toBe(-32601);
    }
    expect(h.probe.calls).toHaveLength(0);
  });

  it('notifications are accepted without a body (202) and run nothing', async () => {
    const res = await h.post(
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { sessionId: alice.sessionId, token: alice.token },
    );
    expect(res.status).toBe(202);
    expect(await res.text()).toBe('');
    // a tools/call sent as a notification (no id) is not executed
    const sneaky = await h.post(
      { jsonrpc: '2.0', method: 'tools/call', params: { arguments: {}, name: 'me_get_profile' } },
      { sessionId: alice.sessionId, token: alice.token },
    );
    expect(sneaky.status).toBeLessThan(500);
    expect(h.probe.calls).toHaveLength(0);
  });

  it('an unknown tool is a protocol error and never touches a handler', async () => {
    for (const name of [
      'nope',
      '__proto__',
      'toString',
      'ME_GET_PROFILE',
      'me_get_profile ',
      'me_get_profile\u0000',
    ]) {
      const res = await readRpc(
        await h.post(rpc(3, 'tools/call', { arguments: {}, name }), {
          sessionId: alice.sessionId,
          token: alice.token,
        }),
      );
      expect(res.status, name).toBeLessThan(500);
      expect(res.rpc?.error?.code ?? res.isError, name).toBeDefined();
      expect(res.raw).not.toContain(REACHED);
    }
    expect(h.probe.calls).toHaveLength(0);
  });
});

describe('sessions are bound to the principal that created them', () => {
  it('a stolen session id with ANOTHER USER token is rejected, indistinguishable from an unknown id, and the session survives', async () => {
    const unknown = await h.post(rpc(2, 'tools/list'), {
      sessionId: 'A'.repeat(43),
      token: bob.token,
    });
    const stolen = await h.post(rpc(2, 'tools/list'), {
      sessionId: alice.sessionId,
      token: bob.token,
    });
    expect(stolen.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await stolen.text()).toBe(await unknown.text());
    expect(stolen.headers.get('www-authenticate')).toBeNull();
    // every verb, and a tool call, fail the same way
    for (const method of ['GET', 'DELETE']) {
      const res = await h.request('/mcp', {
        headers: {
          Accept: ACCEPT,
          Authorization: `Bearer ${bob.token}`,
          'Mcp-Session-Id': alice.sessionId,
        },
        method,
      });
      expect(res.status, method).toBe(404);
    }
    const call = await h.post(rpc(3, 'tools/call', { arguments: {}, name: 'me_get_profile' }), {
      sessionId: alice.sessionId,
      token: bob.token,
    });
    expect(call.status).toBe(404);
    expect(h.probe.calls).toHaveLength(0);
    // the owner's session was not ended by any of it (F12)
    expect((await h.list(alice.token, alice.sessionId)).status).toBe(200);
  });

  it('is also bound to the OAuth client and to the token family', async () => {
    const otherClient = await openSession(h, PEOPLE.admin.id, ALL, { clientId: CLIENT_2 });
    const sameClientNewFamily = await openSession(h, PEOPLE.admin.id, ALL);
    for (const intruder of [otherClient, sameClientNewFamily]) {
      const res = await h.post(rpc(2, 'tools/list'), {
        sessionId: alice.sessionId,
        token: intruder.token,
      });
      expect(res.status).toBe(404);
    }
    expect((await h.list(alice.token, alice.sessionId)).status).toBe(200);
  });

  it('answers a stolen session id with NO token as 401, so a session id is not probe-able without a credential', async () => {
    const res = await h.post(rpc(2, 'tools/list'), { sessionId: alice.sessionId });
    expect(res.status).toBe(401);
  });

  it('still verifies the bearer on every request of a session', async () => {
    const user = h.db.one('oAuthToken', (r) => r.id === bob.jti);
    expect((await h.list(bob.token, bob.sessionId)).status).toBe(200);
    user.revokedAt = new Date();
    expect((await h.list(bob.token, bob.sessionId)).status).toBe(401);
  });

  it('the session is gone after the owner DELETEs it', async () => {
    const s = await openSession(h, PEOPLE.admin.id, ALL);
    const del = await h.request('/mcp', {
      headers: {
        Accept: ACCEPT,
        Authorization: `Bearer ${s.token}`,
        'Mcp-Session-Id': s.sessionId,
      },
      method: 'DELETE',
    });
    expect(del.status).toBe(200);
    expect((await h.list(s.token, s.sessionId)).status).toBe(404);
  });
});

describe('GET (server-to-client stream)', () => {
  const get = (
    token: string | undefined,
    sessionId: string | undefined,
    accept: string = 'text/event-stream',
  ) =>
    h.request('/mcp', {
      headers: {
        Accept: accept,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
      },
      method: 'GET',
    });

  it('needs a bearer, a session id, and a session that belongs to the caller', async () => {
    expect((await get(undefined, alice.sessionId)).status).toBe(401);
    expect((await get(alice.token, undefined)).status).toBe(400);
    expect((await get(alice.token, 'X'.repeat(43))).status).toBe(404);
    expect((await get(bob.token, alice.sessionId)).status).toBe(404);
  });

  it('opens one SSE stream for the owner, and refuses a second concurrent one', async () => {
    const first = await get(alice.token, alice.sessionId);
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toContain('text/event-stream');
    const second = await get(alice.token, alice.sessionId);
    expect(second.status).toBe(409);
    await first.body?.cancel();
  });

  it('requires an Accept that includes text/event-stream', async () => {
    expect((await get(alice.token, alice.sessionId, 'application/json')).status).toBe(406);
  });

  it('sends nothing the client did not ask for: the server never issues requests to the client', async () => {
    const res = await get(alice.token, alice.sessionId);
    const reader = res.body?.getReader();
    // read whatever is immediately available (at most a priming event), without waiting
    const chunk = await Promise.race([
      reader?.read(),
      new Promise<{ value?: Uint8Array }>((r) => setTimeout(() => r({}), 50)),
    ]);
    const text = chunk?.value ? new TextDecoder().decode(chunk.value) : '';
    expect(text).not.toContain('elicitation/create');
    expect(text).not.toContain('sampling/createMessage');
    expect(text).not.toContain('roots/list');
    await reader?.cancel();
  });
});

describe('Origin and DNS rebinding', () => {
  const withOrigin = (origin: string, token: string | undefined = alice.token, method = 'POST') =>
    h.request('/mcp', {
      body: method === 'POST' ? JSON.stringify(rpc(2, 'tools/list')) : null,
      headers: {
        Accept: ACCEPT,
        'Content-Type': 'application/json',
        'Mcp-Session-Id': alice.sessionId,
        Origin: origin,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      method,
    });

  it.each([
    'https://evil.example',
    'null',
    'http://localhost:3000',
    'http://127.0.0.1',
    'https://inspector.example.com.evil.example',
    'https://evil.example/https://inspector.example.com',
    'http://inspector.example.com', // wrong scheme for an allow-listed host
    'https://inspector.example.com:8443',
    'HTTPS://INSPECTOR.EXAMPLE.COM', // exact string compare: no case folding
    '',
  ])('rejects Origin %j even with a valid token and session', async (origin) => {
    const res = await withOrigin(origin);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden_origin' });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('rejects a foreign Origin before authentication (no token oracle) and on every verb', async () => {
    expect((await withOrigin('https://evil.example', undefined)).status).toBe(403);
    for (const method of ['GET', 'DELETE', 'OPTIONS']) {
      expect((await withOrigin('https://evil.example', alice.token, method)).status, method).toBe(
        403,
      );
    }
    expect(h.probe.calls).toHaveLength(0);
  });

  it('allows a listed Origin and the public origin, reflecting exactly that origin (never *, never credentials)', async () => {
    for (const origin of [ORIGIN_OK, ISSUER]) {
      const res = await withOrigin(origin);
      expect(res.status).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBe(origin);
      expect(res.headers.get('access-control-allow-credentials')).toBeNull();
      expect(res.headers.get('vary')).toContain('Origin');
      expect(res.headers.get('access-control-expose-headers')).toContain('Mcp-Session-Id');
    }
  });

  it('a request with no Origin (a non-browser client) is unaffected, but still needs a bearer', async () => {
    const res = await h.request('/mcp', {
      body: JSON.stringify(rpc(2, 'tools/list')),
      headers: { Accept: ACCEPT, 'Content-Type': 'application/json', Host: 'evil.rebind.example' },
      method: 'POST',
    });
    expect(res.status).toBe(401); // a rebound page has no token: cookies are never accepted
  });

  it('never accepts a credential from a cookie, a query string or a form body', async () => {
    const url = `/mcp?access_token=${alice.token}`;
    const viaQuery = await h.request(url, {
      body: JSON.stringify(rpc(2, 'tools/list')),
      headers: {
        Accept: ACCEPT,
        'Content-Type': 'application/json',
        'Mcp-Session-Id': alice.sessionId,
      },
      method: 'POST',
    });
    const viaCookie = await h.request('/mcp', {
      body: JSON.stringify(rpc(2, 'tools/list')),
      headers: {
        Accept: ACCEPT,
        'Content-Type': 'application/json',
        Cookie: `cc_access=${alice.token}; access_token=${alice.token}`,
        'Mcp-Session-Id': alice.sessionId,
      },
      method: 'POST',
    });
    expect(viaQuery.status).toBe(401);
    expect(viaCookie.status).toBe(401);
  });
});

describe('credentials from other systems are not accepted as MCP bearers', () => {
  // Every failed bearer spends the caller IP's unauthenticated budget, and the limiter is
  // shared by the whole file. A random address here once landed on the IP the 429 test
  // below drives to exhaustion (~12% of runs), pre-spending its bucket so the 20th
  // request was already 429. Use a unique, deterministic address from a block (192.0.2.0/24)
  // that no other test in this file uses, so a probe can never touch another test's bucket.
  let probeIp = 0;
  const use = (token: string) =>
    h.post(rpc(2, 'tools/list'), {
      ip: `192.0.2.${(++probeIp % 250) + 1}`,
      sessionId: alice.sessionId,
      token,
    });

  it('rejects a web cc_access JWT, a refresh token, a hook token and alg:none', async () => {
    const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true });
    setKeysForTesting(privateKey, publicKey);
    const webJwt = await issueAccessToken(PEOPLE.admin.id, 'session-1');
    const noneHeader = Buffer.from(
      JSON.stringify({ alg: 'none', kid: h.keyPair.kid, typ: 'at+jwt' }),
    ).toString('base64url');
    const claims = Buffer.from(
      JSON.stringify({
        aud: RESOURCE,
        client_id: 'client-one',
        exp: Math.floor(Date.now() / 1000) + 600,
        fam: 'f',
        iat: 1,
        iss: ISSUER,
        jti: 'j',
        kind: 'MCP_ACCESS',
        nbf: 1,
        scope: 'me:read',
        sub: PEOPLE.admin.id,
      }),
    ).toString('base64url');
    for (const token of [
      webJwt,
      `mcr_${'a'.repeat(43)}`,
      `cch_${'a'.repeat(43)}`,
      `${noneHeader}.${claims}.`,
      `${noneHeader}.${claims}.AAAA`,
    ]) {
      expect((await use(token)).status, token.slice(0, 20)).toBe(401);
    }
  });

  it('rejects tokens that are validly signed by the MCP key but are not MCP access tokens', async () => {
    const key = h.keyPair.privateKey as CryptoKey;
    const base = {
      client_id: 'client-one',
      fam: 'fam',
      kind: 'MCP_ACCESS',
      scope: 'me:read',
    };
    const sign = (over: {
      header?: object;
      claims?: object;
      aud?: string;
      iss?: string;
      omit?: string;
    }) => {
      let jwt = new SignJWT({ ...base, ...(over.claims ?? {}) })
        .setProtectedHeader({
          alg: 'EdDSA',
          kid: h.keyPair.kid,
          typ: 'at+jwt',
          ...(over.header ?? {}),
        })
        .setIssuer(over.iss ?? ISSUER)
        .setSubject(PEOPLE.admin.id)
        .setAudience(over.aud ?? RESOURCE)
        .setIssuedAt()
        .setNotBefore('0s')
        .setExpirationTime('10m');
      if (over.omit !== 'jti') {
        jwt = jwt.setJti(crypto.randomUUID());
      }
      return jwt.sign(key);
    };
    const bad = [
      await sign({ header: { typ: 'JWT' } }), // wrong typ
      await sign({ claims: { kind: 'HOOK' } }), // wrong kind
      await sign({ claims: { kind: undefined } }),
      await sign({ header: { kid: 'some-other-kid' } }), // unknown kid
      await sign({ omit: 'jti' }), // no jti
      await sign({ aud: `${RESOURCE}/` }), // audience is an exact string
      await sign({ aud: 'https://observability.example.com' }), // the web audience
      await sign({ iss: `${ISSUER}/` }),
    ];
    for (const token of bad) {
      expect((await use(token)).status).toBe(401);
    }
    // the same key signing the CORRECT shape is accepted only if a database row backs it
    const noRow = await sign({});
    expect((await use(noRow)).status).toBe(401);
  });

  it('a signature from another key (even with our kid) fails', async () => {
    const other = await generateKeyPair('EdDSA', { extractable: true });
    await exportJWK(other.publicKey);
    const forged = await new SignJWT({
      client_id: 'client-one',
      fam: 'f',
      kind: 'MCP_ACCESS',
      scope: ALL,
    })
      .setProtectedHeader({ alg: 'EdDSA', kid: h.keyPair.kid, typ: 'at+jwt' })
      .setIssuer(ISSUER)
      .setSubject(PEOPLE.admin.id)
      .setAudience(RESOURCE)
      .setIssuedAt()
      .setNotBefore('0s')
      .setExpirationTime('10m')
      .setJti(crypto.randomUUID())
      .sign(other.privateKey);
    expect((await use(forged)).status).toBe(401);
  });
});

describe('401 / 403 / 404 / 429 header shapes', () => {
  it('401 without a token: Bearer + resource_metadata + minimal scope, no error code, no echo', async () => {
    const res = await h.post(rpc(1, 'tools/list'), { ip: '198.51.100.50' });
    expect(res.status).toBe(401);
    const c = challenge(res);
    expect(c).toEqual({ resource_metadata: PRM, scope: 'me:read' });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.json()).toEqual({ error: 'unauthorized' });
  });

  it('401 with a bad token: error="invalid_token" and never why', async () => {
    for (const authorization of [
      'Bearer not-a-token',
      'Bearer ',
      'Basic Zm9vOmJhcg==',
      'Bearer a b',
      `Bearer ${'A'.repeat(5000)}`,
      'bearer',
      'Token abc',
    ]) {
      const res = await h.request('/mcp', {
        body: JSON.stringify(rpc(1, 'tools/list')),
        headers: {
          Accept: ACCEPT,
          Authorization: authorization,
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.60',
        },
        method: 'POST',
      });
      expect(res.status, authorization.slice(0, 20)).toBe(401);
      const c = challenge(res);
      expect(c.resource_metadata).toBe(PRM);
      if (authorization.startsWith('Bearer') && authorization.length > 7) {
        expect(c.error).toBe('invalid_token');
      }
      expect(JSON.stringify(c)).not.toContain('AAAA');
      // one fixed description for every failure: the response never says WHICH check failed
      expect(c.error_description).toBe('The access token is missing, invalid, expired or revoked');
    }
  });

  it('403 insufficient_scope: names the scopes to request, the held scopes are kept, nothing client-supplied is echoed', async () => {
    const res = await h.post(
      rpc(4, 'tools/call', { arguments: ARGS.admin_get_settings, name: 'admin_get_settings' }),
      { sessionId: bob.sessionId, token: bob.token },
    );
    expect(res.status).toBe(403);
    const c = challenge(res);
    expect(c.error).toBe('insufficient_scope');
    expect(c.resource_metadata).toBe(PRM);
    expect(c.scope?.split(' ').sort()).toEqual(['admin:read', 'me:read']);
    expect(c.error_description).not.toContain('admin_get_settings');
    const body = (await res.json()) as { error: { code: number; data: Record<string, unknown> } };
    expect(body.error.code).toBe(-32002);
    expect(body.error.data).toEqual({
      error: 'insufficient_scope',
      missing_scopes: ['admin:read'],
      required_scopes: ['admin:read'],
    });
  });

  it('403 is decided before the handler for every catalogued tool, with the same shape', async () => {
    for (const tool of ALL_TOOLS.filter((t) => !t.scopes.includes('me:read'))) {
      const res = await h.post(
        rpc(4, 'tools/call', { arguments: ARGS[tool.name], name: tool.name }),
        {
          sessionId: bob.sessionId,
          token: bob.token,
        },
      );
      expect(res.status, tool.name).toBe(403);
      expect(challenge(res).error).toBe('insufficient_scope');
    }
    expect(h.probe.calls).toHaveLength(0);
  });

  it('404 for a session carries a JSON-RPC error and no authentication challenge', async () => {
    const res = await h.post(rpc(2, 'tools/list'), {
      sessionId: 'Z'.repeat(43),
      token: alice.token,
    });
    expect(res.status).toBe(404);
    expect(res.headers.get('www-authenticate')).toBeNull();
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32001);
  });

  it('429 for repeated unauthenticated failures from one IP, with Retry-After; another IP is unaffected', async () => {
    const ip = '198.51.100.99';
    const statuses: number[] = [];
    for (let i = 0; i < 23; i++) {
      statuses.push((await h.post(rpc(1, 'tools/list'), { ip })).status);
    }
    expect(statuses.slice(0, 20).every((x) => x === 401)).toBe(true);
    expect(statuses.slice(20)).toEqual([429, 429, 429]);
    const limited = await h.post(rpc(1, 'tools/list'), { ip });
    expect(limited.headers.get('retry-after')).toMatch(/^\d+$/);
    // the limited IP cannot use a good token either until the window passes (budget is per IP)
    // but a different IP, and a legitimate caller, are untouched
    expect((await h.post(rpc(1, 'tools/list'), { ip: '198.51.100.100' })).status).toBe(401);
    expect((await h.list(alice.token, alice.sessionId)).status).toBe(200);
  });

  it('a spoofed leftmost X-Forwarded-For does not buy a fresh unauthenticated budget', async () => {
    const ip = '198.51.100.123';
    for (let i = 0; i < 20; i++) {
      await h.post(rpc(1, 'tools/list'), { headers: { 'X-Forwarded-For': `10.0.0.${i}, ${ip}` } });
    }
    const res = await h.request('/mcp', {
      body: JSON.stringify(rpc(1, 'tools/list')),
      headers: {
        Accept: ACCEPT,
        'Content-Type': 'application/json',
        'X-Forwarded-For': `10.9.9.9, ${ip}`,
      },
      method: 'POST',
    });
    expect(res.status).toBe(429);
  });

  it('request ids: always server-minted; a caller header is never echoed (no header or log injection)', async () => {
    const ok = await h.post(rpc(2, 'tools/list'), {
      headers: { 'X-Request-Id': 'req-abc12345' },
      sessionId: alice.sessionId,
      token: alice.token,
    });
    expect(ok.headers.get('x-request-id')).not.toBe('req-abc12345');
    expect(ok.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    for (const bad of ['short', 'has space in it!', `${'a'.repeat(200)}`, 'x"y;z=1234567']) {
      const res = await h.post(rpc(2, 'tools/list'), {
        headers: { 'X-Request-Id': bad },
        sessionId: alice.sessionId,
        token: alice.token,
      });
      expect(res.headers.get('x-request-id')).not.toBe(bad);
      expect(res.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    }
  });
});
