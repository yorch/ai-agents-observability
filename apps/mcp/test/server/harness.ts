import { Writable } from 'node:stream';
import { signMcpAccessToken } from '@ai-agents-observability/auth/server';
import type { PrismaClient } from '@ai-agents-observability/db';
import { Hono } from 'hono';
import pino from 'pino';

import { createLogger } from '../../src/lib/logger';
import { InMemoryRateLimiter } from '../../src/lib/rate-limit';
import { createMcpRoutes, type McpConfig, type McpDeps, SessionStore } from '../../src/server';
import { ToolRegistry } from '../../src/tools/registry';
import { FakeDb } from '../oauth/fake-db';
import { ISSUER, makeKeyPair, RESOURCE, WEB } from '../oauth/harness';

export const USER_A = '11111111-1111-4111-8111-111111111111';
export const USER_B = '22222222-2222-4222-8222-222222222222';
export const CLIENT_1 = 'client-one';
export const CLIENT_2 = 'client-two';
export const ORIGIN_OK = 'https://inspector.example.com';
export const ACCEPT = 'application/json, text/event-stream';
export const START = new Date('2026-01-01T00:00:00Z');

export function baseConfig(over: Partial<McpConfig> = {}): McpConfig {
  return {
    git_sha: 'test',
    github_allowed_org: undefined,
    mcp_allowed_origins: [ORIGIN_OK],
    mcp_hmac_key: 'k'.repeat(40),
    mcp_public_url: ISSUER,
    mcp_rate_initialize_per_min_user: 20,
    mcp_rate_ipv6_prefix_ceiling_multiplier: 8,
    mcp_rate_protocol_per_min_user: 600,
    mcp_rate_tool_calls_per_min_user: 120,
    mcp_rate_tool_expensive_per_min_user: 20,
    mcp_rate_tool_writes_per_min_user: 30,
    mcp_rate_transcript_bytes_per_10min_user: 5 * 1024 * 1024,
    mcp_rate_unauth_mcp_per_min_ip: 60,
    org_max_retention_days: 730,
    transcript_retention_days: 365,
    trusted_proxy_count: 1,
    web_public_url: WEB,
    ...over,
  };
}

export type LogLine = Record<string, unknown>;

export type McpHarness = {
  app: Hono;
  db: FakeDb;
  deps: McpDeps;
  registry: ToolRegistry;
  sessions: SessionStore;
  limiter: InMemoryRateLimiter;
  clock: { now: Date };
  logs: LogLine[];
  keyPair: Awaited<ReturnType<typeof makeKeyPair>>;
  addUser(id: string, orgRole?: string): void;
  /** Mint a signed access token plus its database row. */
  mint(opts?: MintOptions): Promise<MintedToken>;
  post(body: unknown, opts?: CallOptions): Promise<Response>;
  /** initialize a session; returns its id and the response. */
  init(token: string, opts?: CallOptions): Promise<{ sessionId: string; res: Response }>;
  /** tools/call over an existing session. */
  call(
    token: string,
    sessionId: string,
    name: string,
    args?: unknown,
    opts?: CallOptions,
  ): Promise<RpcResult>;
  list(token: string, sessionId: string): Promise<RpcResult>;
  request(path: string, init?: RequestInit): Promise<Response>;
};

export type MintOptions = {
  userId?: string;
  clientId?: string;
  familyId?: string;
  scopes?: string;
  aud?: string;
  iss?: string;
  ttlSeconds?: number;
  jti?: string;
  row?: boolean;
  keyPair?: Awaited<ReturnType<typeof makeKeyPair>>;
};

export type MintedToken = { token: string; jti: string; familyId: string };

export type CallOptions = {
  token?: string;
  sessionId?: string | undefined;
  headers?: Record<string, string>;
  ip?: string;
  raw?: string;
};

export type RpcResult = {
  status: number;
  headers: Headers;
  /** The JSON-RPC message (parsed from SSE or JSON), if any. */
  rpc: {
    id?: unknown;
    result?: Record<string, unknown>;
    error?: { code: number; message: string; data?: unknown };
  } | null;
  /** Result of a tools/call unpacked: structuredContent / isError text. */
  structured?: Record<string, unknown> | undefined;
  isError?: boolean;
  text?: string;
  errorBody?: { error: { code: string; message: string; data?: Record<string, unknown> } };
  raw: string;
};

export async function readRpc(res: Response): Promise<RpcResult> {
  const raw = await res.text();
  let rpc: RpcResult['rpc'] = null;
  const ct = res.headers.get('content-type') ?? '';
  try {
    if (ct.includes('text/event-stream')) {
      const dataLine = raw
        .split('\n')
        .map((l) => l.trim())
        .find((l) => l.startsWith('data:') && l.slice(5).trim() !== '');
      rpc = dataLine ? JSON.parse(dataLine.slice(5)) : null;
    } else if (raw.trim().startsWith('{')) {
      rpc = JSON.parse(raw);
    }
  } catch {
    rpc = null;
  }
  const out: RpcResult = { headers: res.headers, raw, rpc, status: res.status };
  const result = rpc?.result as
    | {
        structuredContent?: Record<string, unknown>;
        isError?: boolean;
        content?: { text: string }[];
      }
    | undefined;
  if (result && 'content' in result) {
    out.structured = result.structuredContent;
    out.isError = result.isError === true;
    const first = result.content?.[0]?.text;
    if (first !== undefined) {
      out.text = first;
    }
    if (out.isError && out.text) {
      try {
        out.errorBody = JSON.parse(out.text);
      } catch {
        // not a JSON error body
      }
    }
  }
  return out;
}

export async function makeMcpHarness(
  opts: {
    config?: Partial<McpConfig>;
    registry?: ToolRegistry;
    sessionOpts?: ConstructorParameters<typeof SessionStore>[0];
  } = {},
): Promise<McpHarness> {
  const db = new FakeDb();
  const keyPair = await makeKeyPair();
  const clock = { now: new Date(START) };
  db.now = () => new Date(clock.now);
  const limiter = new InMemoryRateLimiter({ now: () => clock.now.getTime() });
  const registry = opts.registry ?? new ToolRegistry({ allowUncatalogued: true });
  const logs: LogLine[] = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      for (const line of String(chunk).split('\n')) {
        if (line.trim()) {
          logs.push(JSON.parse(line));
        }
      }
      cb();
    },
  });
  const logger = createLogger({ destination: sink, level: 'debug' });

  // The raw reads of assertLiveInTx, answered from the fake tables by SQL text:
  // the user probe / lock, the ordered admin-set lock, and the token-row lock.
  (db as unknown as { $queryRaw: unknown }).$queryRaw = async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    const sql = strings.join('?');
    if (sql.includes('FROM audit_log a')) {
      // countDistinctToolCalls: distinct request ids (null ids count one each).
      const [actor, since, action, tool] = values as [string, Date, string, string];
      const ctxs = (db as unknown as { auditContexts: Record<string, unknown>[] }).auditContexts;
      const ids = new Set<string>();
      let nulls = 0;
      for (const row of db.rows('auditLog')) {
        const c = ctxs.find((x) => x.auditLogId === row.id);
        const ts = row.ts instanceof Date ? row.ts : new Date(0);
        if (!c || row.actorUserId !== actor || row.action !== action || c.toolName !== tool) {
          continue;
        }
        if (row.ts !== undefined && ts < since) {
          continue;
        }
        if (c.requestId) {
          ids.add(String(c.requestId));
        } else {
          nulls += 1;
        }
      }
      return [{ calls: BigInt(ids.size + nulls) }];
    }
    if (sql.includes('FROM oauth_tokens')) {
      const t = db.rows('oAuthToken').find((r) => r.id === values[0]);
      return t
        ? [
            {
              client_id: t.clientId,
              family_id: t.familyId,
              kind: t.kind,
              revoked_at: t.revokedAt ?? null,
              user_id: t.userId,
            },
          ]
        : [];
    }
    if (sql.includes('ORDER BY id')) {
      return db
        .rows('user')
        .filter((r) => r.orgRole === 'ORG_ADMIN' && !r.deactivatedAt)
        .map((r) => ({ id: r.id }));
    }
    if (sql.includes('FROM users')) {
      const u = db.rows('user').find((r) => r.id === values[0]);
      return u ? [{ deactivated_at: u.deactivatedAt ?? null, org_role: u.orgRole }] : [];
    }
    return [];
  };

  // The per-actor advisory lock of the durable transcript cap: a no-op here (the fake's
  // transactions already run one at a time). Everything else keeps the fake's behaviour.
  const fakeExecuteRaw = db.$executeRaw;
  (db as unknown as { $executeRaw: unknown }).$executeRaw = async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) =>
    strings.join('?').includes('pg_advisory_xact_lock') ? 0 : fakeExecuteRaw(strings, ...values);

  const sessions = new SessionStore({ ...opts.sessionOpts, now: () => clock.now.getTime() });
  const deps: McpDeps = {
    allRunsDb: () => db as unknown as PrismaClient,
    config: baseConfig(opts.config),
    db: db as unknown as PrismaClient,
    limiter,
    logger,
    now: () => clock.now,
    publicKeys: [keyPair],
    registry,
  };
  const app = new Hono();
  app.route(
    '/',
    createMcpRoutes(async () => deps, { sessions }),
  );

  const h: McpHarness = {
    addUser(id, orgRole = 'MEMBER') {
      db.rows('user').push({ deactivatedAt: null, id, orgRole });
    },
    app,
    async call(token, sessionId, name, args = {}, o = {}) {
      const res = await h.post(
        { id: 2, jsonrpc: '2.0', method: 'tools/call', params: { arguments: args, name } },
        { ...o, sessionId, token },
      );
      return readRpc(res);
    },
    clock,
    db,
    deps,
    async init(token, o = {}) {
      const res = await h.post(
        {
          id: 1,
          jsonrpc: '2.0',
          method: 'initialize',
          params: {
            capabilities: {},
            clientInfo: { name: 'test', version: '1' },
            protocolVersion: '2025-11-25',
          },
        },
        { ...o, token },
      );
      const sessionId = res.headers.get('mcp-session-id') ?? '';
      await res.clone().text();
      return { res, sessionId };
    },
    keyPair,
    limiter,
    async list(token, sessionId) {
      const res = await h.post(
        { id: 3, jsonrpc: '2.0', method: 'tools/list', params: {} },
        { sessionId, token },
      );
      return readRpc(res);
    },
    logs,
    async mint(m = {}) {
      const userId = m.userId ?? USER_A;
      const clientId = m.clientId ?? CLIENT_1;
      const familyId = m.familyId ?? crypto.randomUUID();
      const jti = m.jti ?? crypto.randomUUID();
      const scope = m.scopes ?? 'me:read';
      const ttl = m.ttlSeconds ?? 600;
      const signed = await signMcpAccessToken(m.keyPair ?? keyPair, {
        aud: m.aud ?? RESOURCE,
        client_id: clientId,
        fam: familyId,
        iss: m.iss ?? ISSUER,
        jti,
        now: Math.floor(clock.now.getTime() / 1000),
        scope,
        sub: userId,
        ttlSeconds: ttl,
      });
      if (m.row !== false) {
        db.rows('oAuthToken').push({
          audience: RESOURCE,
          clientId,
          expiresAt: new Date(signed.expiresAt * 1000),
          familyId,
          id: jti,
          issuedAt: new Date(clock.now),
          kind: 'ACCESS',
          lastUsedAt: null,
          parentId: null,
          revokedAt: null,
          revokedReason: null,
          scope,
          tokenHash: null,
          usedAt: null,
          userId,
        });
      }
      return { familyId, jti, token: signed.token };
    },
    async post(body, o = {}) {
      const headers: Record<string, string> = {
        Accept: ACCEPT,
        'Content-Type': 'application/json',
        'X-Forwarded-For': o.ip ?? '203.0.113.7',
        ...o.headers,
      };
      if (o.token) {
        headers.Authorization = `Bearer ${o.token}`;
      }
      if (o.sessionId) {
        headers['Mcp-Session-Id'] = o.sessionId;
      }
      return app.request('/mcp', {
        body: o.raw ?? JSON.stringify(body),
        headers,
        method: 'POST',
      });
    },
    registry,
    async request(path, init) {
      return app.request(path, {
        ...init,
        headers: { 'X-Forwarded-For': '203.0.113.7', ...(init?.headers as Record<string, string>) },
      });
    },
    sessions,
  };
  h.addUser(USER_A);
  h.addUser(USER_B);
  return h;
}

/** A silent pino for code that wants one. */
export const silentLogger = pino({ level: 'silent' });

/** The JSON-RPC `result` of a response, typed by the caller. */
export function resultOf<T>(r: RpcResult): T {
  return (r.rpc?.result ?? {}) as T;
}

/** Names from a tools/list response. */
export function toolNames(r: RpcResult): string[] {
  return resultOf<{ tools: { name: string }[] }>(r).tools.map((t) => t.name);
}
