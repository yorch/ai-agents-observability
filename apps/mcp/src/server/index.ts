import { formatScopeString } from '@ai-agents-observability/schemas';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { type Context, Hono } from 'hono';

import {
  insufficientScopeChallenge,
  insufficientScopeMessage,
  unauthorizedChallenge,
} from '../auth/challenge';
import { authenticate, type McpPrincipal } from '../auth/verify';
import { type McpLogger, requestLogger, safeError } from '../lib/logger';
import { chargeIp, peekIp } from '../lib/rate-limit';
import { buildRequestMeta, type McpRequestMeta } from '../lib/request-meta';
import {
  issuerOf,
  type McpDeps,
  type ResolvedMcpDeps,
  resolveConfiguredDeps,
  resolveDeps,
  resourceOf,
} from './deps';
import { createSdkServer, type RequestState, STATE_KEY } from './mcp-server';
import { AuditDedupe, type CallEnv, prepareToolCall } from './pipeline';
import {
  isSupportedProtocolVersion,
  LATEST_PROTOCOL_VERSION,
  RPC,
  readMessage,
  rpcError,
} from './protocol';
import { bindingMatches, bindingOf, newSessionId, SessionStore } from './sessions';

export {
  configureMcp,
  type McpConfig,
  type McpDeps,
  resetMcpConfiguration,
} from './deps';
export { SessionStore } from './sessions';

/**
 * The MCP server core: Streamable HTTP at `/mcp` (docs/mcp/DESIGN.md 1.2, 4.3, 4.5).
 *
 * Request order, each step able to stop the request before the next:
 *   Origin allow-list -> method -> unauthenticated-IP budget -> bearer verification
 *   -> body read (size cap) and JSON-RPC shape (no batches) -> session lookup and
 *   principal binding -> `MCP-Protocol-Version` -> (tools/call) prepare: scopes ->
 *   SDK transport, whose handlers run the rest of the tool pipeline.
 */

const SESSION_NOT_FOUND_TEXT = 'Session not found. Send initialize to start a new one.';
const MAX_BODY_BYTES = 1024 * 1024;
const ALLOW = 'GET, POST, DELETE, OPTIONS';
const BASE_HEADERS = { 'X-Content-Type-Options': 'nosniff' } as const;

type RouteResult = { response: Response; fields?: Record<string, string | number | undefined> };

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json', ...headers },
    status,
  });
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function isAllowedOrigin(origin: string, deps: ResolvedMcpDeps): boolean {
  return (
    deps.config.mcp_allowed_origins.includes(origin) ||
    origin === originOf(deps.config.mcp_public_url)
  );
}

/** Read at most `max` bytes of the body; `null` when it is larger. */
async function readLimited(req: Request, max: number): Promise<string | null> {
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > max) {
    return null;
  }
  if (!req.body) {
    return '';
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const chunk of chunks) {
    all.set(chunk, off);
    off += chunk.length;
  }
  return new TextDecoder().decode(all);
}

function decorate(res: Response, extra: Record<string, string>): Response {
  try {
    for (const [k, v] of Object.entries(extra)) {
      if (k === 'Vary') {
        res.headers.append(k, v);
      } else if (!res.headers.has(k)) {
        res.headers.set(k, v);
      }
    }
    return res;
  } catch {
    // Immutable headers (a Response from fetch): rebuild with the extra headers.
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(extra)) {
      if (k === 'Vary') {
        headers.append(k, v);
      } else if (!headers.has(k)) {
        headers.set(k, v);
      }
    }
    return new Response(res.body, { headers, status: res.status, statusText: res.statusText });
  }
}

export function createMcpRoutes(
  getDeps: () => Promise<McpDeps>,
  opts: { sessions?: SessionStore } = {},
): Hono {
  const app = new Hono();
  const sessions = opts.sessions ?? new SessionStore();
  const auditSeen = new AuditDedupe();
  const resolved = new WeakMap<McpDeps, ResolvedMcpDeps>();
  const toolsReady = new WeakMap<McpDeps, Promise<void>>();

  const resolve = (raw: McpDeps): ResolvedMcpDeps => {
    let r = resolved.get(raw);
    if (!r) {
      r = resolveDeps(raw);
      resolved.set(raw, r);
    }
    return r;
  };

  const ensureTools = (raw: McpDeps): Promise<void> => {
    let p = toolsReady.get(raw);
    if (!p) {
      p = (raw.ensureTools ?? (() => Promise.resolve()))();
      toolsReady.set(raw, p);
      p.catch(() => toolsReady.delete(raw));
    }
    return p;
  };

  async function route(
    c: Context,
    raw: McpDeps,
    deps: ResolvedMcpDeps,
    meta: McpRequestMeta,
    log: McpLogger,
  ): Promise<RouteResult> {
    const req = c.req.raw;
    const method = req.method.toUpperCase();
    const { config } = deps;

    // 1. Origin / DNS rebinding. Non-browser clients send no Origin and are unaffected.
    const origin = req.headers.get('origin');
    if (origin !== null && !isAllowedOrigin(origin, deps)) {
      log.warn({ origin: origin.slice(0, 200) }, 'mcp.origin_rejected');
      return { response: json(403, { error: 'forbidden_origin' }) };
    }

    // 2. Method.
    if (method === 'OPTIONS') {
      return {
        response: new Response(null, {
          headers: {
            Allow: ALLOW,
            ...(origin !== null
              ? {
                  'Access-Control-Allow-Headers':
                    'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID',
                  'Access-Control-Allow-Methods': ALLOW,
                  'Access-Control-Max-Age': '600',
                }
              : {}),
          },
          status: 204,
        }),
      };
    }
    if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
      return { response: json(405, { error: 'method_not_allowed' }, { Allow: ALLOW }) };
    }

    // 3. Unauthenticated budget per IP: only FAILED authentications spend it, so
    //    legitimate traffic never competes with a scanner for the same bucket.
    const unauthRule = { limit: config.mcp_rate_unauth_mcp_per_min_ip, windowMs: 60_000 };
    const ceilingMultiplier = config.mcp_rate_ipv6_prefix_ceiling_multiplier;
    const budget = peekIp(deps.limiter, 'mcp:unauth:', meta.ip, unauthRule, ceilingMultiplier);
    if (!budget.allowed) {
      return {
        response: json(
          429,
          { error: 'rate_limited' },
          { 'Retry-After': String(budget.retryAfterS) },
        ),
      };
    }

    // 4. Bearer verification (signature, claims, revocation, live role). Never cached.
    const auth = await authenticate(req.headers, {
      audience: resourceOf(config),
      db: deps.db,
      issuer: issuerOf(config),
      keys: deps.publicKeys,
      now: deps.now,
    });
    if (!auth.ok) {
      if (auth.reason === 'unavailable') {
        return {
          response: json(503, { error: 'temporarily_unavailable' }, { 'Retry-After': '5' }),
        };
      }
      chargeIp(deps.limiter, 'mcp:unauth:', meta.ip, unauthRule, ceilingMultiplier);
      return {
        response: json(
          401,
          { error: 'unauthorized' },
          {
            'WWW-Authenticate': unauthorizedChallenge(config, {
              invalidToken: auth.reason === 'invalid',
            }),
          },
        ),
      };
    }
    const principal = auth.principal;
    const fields = { client_id: principal.channel.clientId, user_id: principal.userId };
    await ensureTools(raw);

    // 5. Authenticated non-tool traffic is budgeted per user too (tools/call spends its own
    //    classes in the pipeline). GET/DELETE here; POST once the method is known below.
    const spendProtocol = (initialize: boolean): Response | null => {
      const rules: Array<[string, number]> = [
        [`mcp:proto:${principal.userId}`, config.mcp_rate_protocol_per_min_user],
      ];
      if (initialize) {
        rules.push([`mcp:init:${principal.userId}`, config.mcp_rate_initialize_per_min_user]);
      }
      for (const [key, limit] of rules) {
        const d = deps.limiter.consume(key, { limit, windowMs: 60_000 });
        if (!d.allowed) {
          log.warn({ ...fields }, 'mcp.protocol_rate_limited');
          return json(429, { error: 'rate_limited' }, { 'Retry-After': String(d.retryAfterS) });
        }
      }
      return null;
    };

    const env: CallEnv = { auditSeen, deps };
    const protoHeader = req.headers.get('mcp-protocol-version');
    const sessionHeader = req.headers.get('mcp-session-id');

    // ── GET (server-to-client stream) and DELETE (end session) ─────────────────
    if (method !== 'POST') {
      const limited = spendProtocol(false);
      if (limited) {
        return { fields, response: limited };
      }
      const found = lookupSession(sessionHeader, principal, log);
      if ('response' in found) {
        return { fields, response: found.response };
      }
      if (protoHeader !== null && !isSupportedProtocolVersion(protoHeader)) {
        return { fields, response: unsupportedVersion(protoHeader) };
      }
      sessions.touch(found.session);
      const state = baseState(principal, meta, log, found.session.id);
      return {
        fields,
        response: await found.session.transport.handleRequest(req, {
          authInfo: authInfoFor(principal, state),
        }),
      };
    }

    // ── POST ───────────────────────────────────────────────────────────────────
    const text = await readLimited(req, MAX_BODY_BYTES);
    if (text === null) {
      return {
        fields,
        response: rpcError(413, RPC.invalidRequest, 'Request body too large'),
      };
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return { fields, response: rpcError(400, RPC.parseError, 'Parse error: invalid JSON') };
    }
    // One HTTP request is exactly one JSON-RPC message (so a scope failure can be one 403).
    if (Array.isArray(body)) {
      return {
        fields,
        response: rpcError(400, RPC.invalidRequest, 'JSON-RPC batches are not supported'),
      };
    }
    const msg = readMessage(body);
    if (!msg) {
      return { fields, response: rpcError(400, RPC.invalidRequest, 'Invalid JSON-RPC message') };
    }
    const rpcFields: Record<string, string | number | undefined> = {
      ...fields,
      rpc_method: msg.method,
    };

    if (msg.method !== 'tools/call') {
      const limited = spendProtocol(msg.method === 'initialize');
      if (limited) {
        return { fields: rpcFields, response: limited };
      }
    }

    if (msg.method === 'initialize') {
      if (sessionHeader !== null) {
        return {
          fields: rpcFields,
          response: rpcError(400, RPC.invalidRequest, 'initialize must not carry a session id'),
        };
      }
      return {
        fields: rpcFields,
        response: await initialize(req, body, principal, meta, log, env),
      };
    }

    const found = lookupSession(sessionHeader, principal, log);
    if ('response' in found) {
      return { fields: rpcFields, response: found.response };
    }
    if (protoHeader !== null && !isSupportedProtocolVersion(protoHeader)) {
      return { fields: rpcFields, response: unsupportedVersion(protoHeader) };
    }
    sessions.touch(found.session);

    const state = baseState(principal, meta, log, found.session.id);
    if (msg.method === 'tools/call') {
      const params = msg.params as { name?: unknown; arguments?: unknown } | undefined;
      if (typeof params?.name === 'string') {
        const prep = await prepareToolCall({
          env,
          logger: log,
          meta,
          name: params.name,
          principal,
          rawArgs: params.arguments,
          sessionId: found.session.id,
          signal: req.signal,
        });
        if (prep.kind === 'insufficient_scope') {
          log.info(
            { missing: formatScopeString(prep.missing), tool: params.name },
            'mcp.insufficient_scope',
          );
          return {
            fields: { ...rpcFields, tool: params.name },
            response: json(
              403,
              {
                error: {
                  code: RPC.insufficientScope,
                  data: {
                    error: 'insufficient_scope',
                    missing_scopes: prep.missing,
                    required_scopes: prep.required,
                  },
                  message: insufficientScopeMessage(prep.missing),
                },
                id: msg.id ?? null,
                jsonrpc: '2.0',
              },
              {
                'WWW-Authenticate': insufficientScopeChallenge(config, prep.held, prep.required),
              },
            ),
          };
        }
        if (prep.kind === 'unknown_tool') {
          state.unknownTool = params.name;
        } else {
          state.prepared = prep.prepared;
        }
        rpcFields.tool = params.name;
      }
    }

    return {
      fields: rpcFields,
      response: await found.session.transport.handleRequest(req, {
        authInfo: authInfoFor(principal, state),
        parsedBody: body,
      }),
    };
  }

  /** Session lookup + principal binding. A mismatch rejects THIS request only (F12). */
  function lookupSession(
    id: string | null,
    principal: McpPrincipal,
    log: McpLogger,
  ): { session: ReturnType<SessionStore['get']> & object } | { response: Response } {
    if (!id) {
      return {
        response: rpcError(
          400,
          RPC.invalidRequest,
          'Mcp-Session-Id header is required. Send initialize first.',
        ),
      };
    }
    const session = sessions.get(id);
    if (!session) {
      return { response: rpcError(404, RPC.sessionNotFound, SESSION_NOT_FOUND_TEXT) };
    }
    if (!bindingMatches(session.binding, bindingOf(principal))) {
      log.warn(
        { session: id.slice(0, 8), user_id: principal.userId },
        'mcp.session_binding_mismatch',
      );
      // Same answer as an unknown id (no oracle), and the session is left untouched.
      return { response: rpcError(404, RPC.sessionNotFound, SESSION_NOT_FOUND_TEXT) };
    }
    return { session };
  }

  async function initialize(
    req: Request,
    body: unknown,
    principal: McpPrincipal,
    meta: McpRequestMeta,
    log: McpLogger,
    env: CallEnv,
  ): Promise<Response> {
    // Pin the protocol: the SDK would also accept older revisions, so an unsupported
    // request is answered with our latest and the client decides whether to continue.
    const params = (body as { params?: { protocolVersion?: unknown } }).params;
    if (params && !isSupportedProtocolVersion(params.protocolVersion as string)) {
      params.protocolVersion = LATEST_PROTOCOL_VERSION;
    }

    let sessionId: string | null = null;
    const transport = new WebStandardStreamableHTTPServerTransport({
      onsessionclosed: (id) => {
        sessions.forget(id);
      },
      onsessioninitialized: (id) => {
        sessionId = id;
        sessions.add({ binding: bindingOf(principal), id, server, transport });
      },
      sessionIdGenerator: newSessionId,
    });
    const server = createSdkServer(env, {
      onError: (err) => log.warn({ err: safeError(err) }, 'mcp.sdk_error'),
    });
    transport.onclose = () => {
      if (sessionId) {
        sessions.forget(sessionId);
      }
    };
    await server.connect(transport);

    const state = baseState(principal, meta, log, 'initializing');
    let response: Response;
    try {
      response = await transport.handleRequest(req, {
        authInfo: authInfoFor(principal, state),
        parsedBody: body,
      });
    } catch (err) {
      await server.close().catch(() => undefined);
      throw err;
    }
    if (!sessionId) {
      // initialize failed before a session existed (bad Accept, bad content type, ...).
      await server.close().catch(() => undefined);
    }
    return response;
  }

  const handle = async (c: Context): Promise<Response> => {
    const startedAt = Date.now();
    let raw: McpDeps;
    try {
      raw = await getDeps();
    } catch {
      return json(503, { error: 'server_not_configured' }, { 'Retry-After': '5' });
    }
    const deps = resolve(raw);
    const meta = buildRequestMeta(c, deps.config.trusted_proxy_count);
    const log = requestLogger(deps.logger, {
      ...(meta.clientRequestId ? { client_request_id: meta.clientRequestId } : {}),
      request_id: meta.requestId,
    });

    let out: RouteResult;
    try {
      out = await route(c, raw, deps, meta, log);
    } catch (err) {
      log.error({ err: safeError(err) }, 'mcp.unhandled_error');
      out = { response: rpcError(500, -32603, 'Internal error') };
    }

    const origin = c.req.raw.headers.get('origin');
    const corsOk = origin !== null && isAllowedOrigin(origin, deps);
    const response = decorate(out.response, {
      ...BASE_HEADERS,
      'X-Request-Id': meta.requestId,
      ...(corsOk && origin
        ? {
            'Access-Control-Allow-Origin': origin,
            'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate, Retry-After',
            Vary: 'Origin',
          }
        : {}),
    });
    log.info(
      {
        ...out.fields,
        duration_ms: Date.now() - startedAt,
        http_method: c.req.method,
        status: response.status,
      },
      'mcp.request',
    );
    return response;
  };

  app.all('/mcp', handle);
  return app;
}

function baseState(
  principal: McpPrincipal,
  meta: McpRequestMeta,
  logger: McpLogger,
  sessionId: string,
): RequestState {
  return { logger, meta, prepared: null, principal, sessionId, unknownTool: null };
}

function authInfoFor(principal: McpPrincipal, state: RequestState) {
  return {
    clientId: principal.channel.clientId,
    // The raw token is never handed to the SDK or to handlers.
    extra: { [STATE_KEY]: state },
    scopes: [...principal.channel.scopes],
    token: '',
  };
}

function unsupportedVersion(v: string): Response {
  return rpcError(
    400,
    RPC.invalidRequest,
    `Unsupported MCP-Protocol-Version: ${v.slice(0, 40)}. Supported: 2025-11-25, 2025-06-18`,
  );
}

/** The process-wide session store, exported so shutdown can close it. */
export const mcpSessions = new SessionStore();

export const mcpRoutes = createMcpRoutes(resolveConfiguredDeps, { sessions: mcpSessions });
