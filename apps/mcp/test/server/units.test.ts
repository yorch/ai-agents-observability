import { Writable } from 'node:stream';

import {
  asUntrusted,
  confirmFields,
  defineToolMeta,
  MAX_RESULT_BYTES,
  untrusted,
  untrustedOrNull,
  writeResult,
} from '@ai-agents-observability/schemas';
import { Hono } from 'hono';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createApp } from '../../src/app';
import { loadConfig } from '../../src/config';
import { approvalUrl, argsHashOf, confirmableArgs } from '../../src/lib/confirm';
import { createCursorCodec, deriveKey } from '../../src/lib/cursor';
import { createLogger, REDACT_PATHS } from '../../src/lib/logger';
import { buildRequestMeta, clientRequestIdFrom } from '../../src/lib/request-meta';
import {
  cleanUntrustedText,
  containsUntrusted,
  renderFencedText,
  truncateText,
  truncateUntrusted,
  truncateUntrustedBySchema,
} from '../../src/lib/untrusted';
import { configureMcp, resetMcpConfiguration } from '../../src/server';
import {
  ACTION_ERROR_TO_TOOL_ERROR,
  McpToolError,
  toolErrorFromAction,
  unwrapAction,
} from '../../src/server/errors';
import { capToBytes, finalizeOutput } from '../../src/server/output';
import { AuditDedupe, auditDedupeKey, TEAM_POLL_AUDIT_TTL_MS } from '../../src/server/pipeline';
import { readyzRoutes } from '../../src/server/readyz';
import {
  defaultRegistry,
  defineTool,
  registerAllTools,
  ToolRegistry,
} from '../../src/tools/registry';
import { baseConfig, makeMcpHarness } from './harness';
import { allTestTools, echoTool, readBase } from './tools';

describe('cursor codec', () => {
  const bind = { argsHash: 'abc', tool: 'tool_x', userId: 'u1' };

  it('round-trips a payload', async () => {
    const codec = createCursorCodec('s'.repeat(40));
    const token = await codec.encode({ after: 'k', at: 5 }, bind);
    expect(await codec.decode(token, bind)).toEqual({ after: 'k', at: 5 });
    expect(token.length).toBeLessThan(500);
  });

  it('rejects tampering, a changed binding and expiry, always as invalid_input', async () => {
    const codec = createCursorCodec('s'.repeat(40));
    const now = new Date('2026-01-01T00:00:00Z');
    const token = await codec.encode({ at: 5 }, bind, now);
    for (const bad of [
      token.slice(0, -2),
      `${token}x`,
      token.replace('v1.', 'v2.'),
      'garbage',
      '',
      `${token}.extra`,
    ]) {
      await expect(codec.decode(bad, bind, now)).rejects.toMatchObject({ code: 'invalid_input' });
    }
    for (const other of [
      { ...bind, userId: 'u2' },
      { ...bind, tool: 'tool_y' },
      { ...bind, argsHash: 'zzz' },
    ]) {
      await expect(codec.decode(token, other, now)).rejects.toMatchObject({
        code: 'invalid_input',
      });
    }
    await expect(
      codec.decode(token, bind, new Date(now.getTime() + 2 * 3_600_000)),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('does not verify under a key derived from another secret or another HKDF domain', async () => {
    const a = createCursorCodec('a'.repeat(40));
    const b = createCursorCodec('b'.repeat(40));
    const token = await a.encode({ at: 1 }, bind);
    await expect(b.decode(token, bind)).rejects.toMatchObject({ code: 'invalid_input' });

    const k1 = await deriveKey('a'.repeat(40), 'cursor');
    const k2 = await deriveKey('a'.repeat(40), 'other');
    const sig = await crypto.subtle.sign('HMAC', k1, new TextEncoder().encode('x'));
    expect(await crypto.subtle.verify('HMAC', k2, sig, new TextEncoder().encode('x'))).toBe(false);
  });

  it('refuses to mint an oversized cursor (a tool bug, not user input)', async () => {
    const codec = createCursorCodec('s'.repeat(40));
    await expect(codec.encode({ big: 'x'.repeat(1000) }, bind)).rejects.toMatchObject({
      code: 'internal',
    });
  });
});

describe('untrusted helpers', () => {
  it('truncates with a marker inside the limit and never splits a surrogate pair', () => {
    const t = truncateText('a'.repeat(5000), 100);
    expect(t.length).toBe(100);
    expect(t.endsWith('…[truncated]')).toBe(true);
    const emoji = truncateText('😀'.repeat(3000), 4096);
    expect(emoji.length).toBeLessThanOrEqual(4096);
    expect(emoji).toBe(emoji.toWellFormed());
    expect(truncateText('short', 100)).toBe('short');
  });

  it('cleans control characters and lone surrogates but keeps newlines and tabs', () => {
    expect(cleanUntrustedText('a\u0000\u0007b\nc\td\u009fe\ud800')).toBe('a��b\nc\td�e�');
  });

  it('removes characters a reviewer cannot see but a model reads, and keeps ZWJ and RLM', () => {
    const tags = [...'run'].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('');
    expect(cleanUntrustedText(`a${tags}b\u202Ec\u2066d\u200Be\u2060f\uFEFFg`)).toBe('abcdefg');
    const kept = '\u{1F469}\u200D\u{1F4BB} \u200F\u05D0 \u0645\u06CC\u200C\u062E';
    expect(cleanUntrustedText(kept)).toBe(kept);
  });

  it('walks nested output and only touches untrusted wrappers', () => {
    const out = truncateUntrusted(
      { a: [{ untrusted: true, value: 'x'.repeat(10) }], id: 'y'.repeat(10), n: 1 },
      5,
    ) as { a: { value: string }[]; id: string };
    expect(out.a[0]?.value.length).toBeLessThanOrEqual(5);
    expect(out.id).toBe('y'.repeat(10));
    expect(containsUntrusted(out)).toBe(true);
    expect(containsUntrusted({ ok: true })).toBe(false);
  });

  it('honours the per-field maxChars an untrusted() schema declares', () => {
    const schema = z.object({
      cell: z.union([z.number(), untrusted()]),
      note: untrustedOrNull(),
      turns: z.array(z.object({ text: untrusted(65536) })),
    });
    const big = 'a\u0000b'.repeat(15000); // 45000 chars, over the 4096 default
    const out = truncateUntrustedBySchema(
      {
        cell: { untrusted: true, value: big },
        note: { untrusted: true, value: big },
        turns: [{ text: { untrusted: true, value: big } }],
      },
      schema,
    ) as {
      cell: { value: string };
      note: { value: string };
      turns: { text: { value: string } }[];
    };
    expect(out.turns[0]?.text.value.length).toBe(45000);
    expect(out.turns[0]?.text.value).not.toContain('\u0000');
    expect(out.note.value.length).toBe(4096);
    expect(out.cell.value.length).toBe(4096);
    const huge = truncateUntrustedBySchema(
      { turns: [{ text: { untrusted: true, value: 'x'.repeat(70000) } }] },
      schema,
    ) as { turns: { text: { value: string } }[] };
    expect(huge.turns[0]?.text.value.length).toBe(65536);
    expect(huge.turns[0]?.text.value.endsWith('…[truncated]')).toBe(true);
  });

  it('adds no fence when nothing is untrusted', () => {
    expect(renderFencedText({ ok: true })).toBe('{"ok":true}');
  });
});

describe('result size cap', () => {
  it('leaves small results alone', () => {
    const r = capToBytes({ items: [1, 2, 3], truncated: false }, 1000);
    expect(r.truncated).toBe(false);
  });

  it('halves the largest array until it fits, flags the page and drops next_cursor', () => {
    const input = {
      items: Array.from({ length: 100 }, (_, i) => ({ i, pad: 'p'.repeat(100) })),
      next_cursor: 'abc',
      small: [1],
      truncated: false,
    };
    const r = capToBytes(input, 2000);
    expect(r.truncated).toBe(true);
    expect(JSON.stringify(r.value).length).toBeLessThanOrEqual(2000);
    expect(r.value.truncated).toBe(true);
    expect(r.value.next_cursor).toBeNull();
    expect((r.value as unknown as { hint: string }).hint).toContain('size cap');
    expect(r.value.small).toEqual([1]);
    // The input is not mutated.
    expect(input.items).toHaveLength(100);
  });

  it('refuses (internal) a result that no array can shrink', () => {
    const schema = z.object({ v: untrusted(8000) });
    expect(() =>
      finalizeOutput(schema, { v: asUntrusted('é'.repeat(4000)) }, 1000, () => undefined),
    ).toThrow(McpToolError);
  });

  it('truncates an untrusted value that exceeds a schema-specific max instead of failing', () => {
    const schema = z.object({ v: untrusted(50) });
    const out = finalizeOutput(
      schema,
      { v: asUntrusted('x'.repeat(500)) },
      10_000,
      () => undefined,
    );
    const v = (out.structured.v as { value: string }).value;
    expect(v.length).toBeLessThanOrEqual(50);
    expect(v.endsWith('…[truncated]')).toBe(true);
  });

  it('keeps a transcript-sized field whole up to its declared max, and still caps the response', () => {
    const turn = (n: number) => ({ text: asUntrusted('t'.repeat(n)) });
    const schema = z.object({ turns: z.array(z.object({ text: untrusted(65536) })) });
    const one = finalizeOutput(schema, { turns: [turn(60_000)] }, 102_400, () => undefined);
    expect(
      (
        (one.structured.turns as { text: { value: string } }[])[0] as never as {
          text: { value: string };
        }
      ).text.value,
    ).toHaveLength(60_000);
    // Two such turns exceed the 100 KiB response cap: whole turns are dropped, never cut to 4 KiB.
    const two = finalizeOutput(
      schema,
      { turns: [turn(60_000), turn(60_000)] },
      102_400,
      () => undefined,
    );
    expect(two.truncated).toBe(true);
    expect((two.structured.turns as unknown[]).length).toBe(1);
    // A value over its own declared max is cut to that max, marker included.
    const over = finalizeOutput(schema, { turns: [turn(70_000)] }, 102_400, () => undefined);
    const text = (over.structured.turns as { text: { value: string } }[])[0]?.text.value ?? '';
    expect(text.length).toBe(65_536);
    expect(text.endsWith('…[truncated]')).toBe(true);
  });
});

describe('audit dedupe', () => {
  const principal = { channel: { jti: 'j1' }, userId: 'u1' };

  it('keys transcript pages per session and team polls per team, for an hour', () => {
    const t = auditDedupeKey({ action: 'VIEW_TRANSCRIPT', targetSessionId: 's1' }, principal);
    expect(t?.ttlMs).toBeUndefined();
    const poll = auditDedupeKey({ action: 'VIEW_SESSION', targetTeamId: 't1' }, principal);
    expect(poll?.ttlMs).toBe(TEAM_POLL_AUDIT_TTL_MS);
    expect(poll?.key).not.toBe(
      auditDedupeKey({ action: 'VIEW_SESSION', targetTeamId: 't2' }, principal)?.key,
    );
    expect(auditDedupeKey({ action: 'VIEW_SESSION', targetSessionId: 's1' }, principal)).toBeNull();
    expect(auditDedupeKey({ action: 'EXPORT', targetTeamId: 't1' }, principal)).toBeNull();
  });

  it('expires a timed entry after its ttl', () => {
    const d = new AuditDedupe();
    d.add('k', 1000, 0);
    expect(d.has('k', 999)).toBe(true);
    expect(d.has('k', 1000)).toBe(false);
    d.add('forever', undefined, 0);
    expect(d.has('forever', 10 ** 12)).toBe(true);
  });
});

describe('confirm helpers', () => {
  it('hashes arguments without the confirm protocol fields and independent of key order', async () => {
    const a = await argsHashOf({ a: { x: [1, 2], y: 1 }, b: 2, confirm: false });
    const b = await argsHashOf({ a: { x: [1, 2], y: 1 }, b: 2, confirm: true, confirm_token: 't' });
    expect(a).toBe(b);
    expect(await argsHashOf({ a: 1 })).not.toBe(await argsHashOf({ a: 2 }));
    expect(confirmableArgs({ confirm: true, confirm_token: 'x', v: 1 })).toEqual({ v: 1 });
  });

  it('builds the approval URL on the web host', () => {
    expect(approvalUrl('https://web.example.com', 'id-1')).toBe(
      'https://web.example.com/oauth/approve?c=id-1',
    );
  });
});

describe('defineTool and the registry', () => {
  it('refuses a free-text string in an output schema that is not untrusted()', () => {
    const meta = defineToolMeta({
      ...readBase,
      input: z.object({}),
      name: 'test_leaky',
      output: z.object({ s: z.string() }),
    });
    expect(() => defineTool(meta, async () => ({ s: 'x' }))).toThrow(/non-untrusted/);
  });

  it('requires write tools to take confirm and supply preview', () => {
    const writeMeta = <I extends z.ZodType>(name: string, input: I) =>
      defineToolMeta({
        ...readBase,
        annotations: { ...readBase.annotations, readOnlyHint: false },
        audit: 'in_tx',
        auditAction: 'PRIVACY_POLICY_CHANGED',
        input,
        kind: 'write',
        limits: { maxBytes: MAX_RESULT_BYTES, rate: 'write' },
        name,
        output: writeResult(z.object({})),
      });
    const handler = async () => ({
      audit_log_id: null,
      result: {},
      status: 'applied' as const,
    });
    expect(() => defineTool(writeMeta('test_w', z.object({})), handler)).toThrow(/confirm/);
    expect(() => defineTool(writeMeta('test_w2', z.object({ ...confirmFields })), handler)).toThrow(
      /preview/,
    );
  });

  it('requires resolveAccess for target-dependent access rules', () => {
    const lead = defineToolMeta({
      ...readBase,
      access: 'lead',
      input: z.object({}),
      name: 'test_lead',
      output: z.object({ ok: z.literal(true) }),
    });
    expect(() => defineTool(lead, async () => ({ ok: true as const }))).toThrow(/resolveAccess/);
  });

  it('rejects malformed names', () => {
    const meta = defineToolMeta({
      ...readBase,
      input: z.object({}),
      name: 'BadName',
      output: z.object({ ok: z.literal(true) }),
    });
    expect(() => defineTool(meta, async () => ({ ok: true as const }))).toThrow(/snake_case/);
  });

  it('rejects duplicates and, by default, tools that are not the catalogue entry', () => {
    const reg = new ToolRegistry({ allowUncatalogued: true });
    reg.register(echoTool);
    expect(() => reg.register(echoTool)).toThrow(/already registered/);
    expect(() => new ToolRegistry().register(echoTool)).toThrow(/catalogue/);
  });

  it('registerAllTools is idempotent (a second call registers nothing more)', async () => {
    const reg = new ToolRegistry();
    await registerAllTools(reg);
    const size = reg.size;
    await registerAllTools(reg);
    expect(reg.size).toBe(size);
    expect(defaultRegistry.size).toBe(0);
  });
});

describe('action error mapping', () => {
  it('maps every action error to a tool error code; insufficient_scope is never one', () => {
    expect(ACTION_ERROR_TO_TOOL_ERROR.insufficient_scope).toBe('forbidden');
    expect(ACTION_ERROR_TO_TOOL_ERROR.last_admin).toBe('conflict');
    expect(ACTION_ERROR_TO_TOOL_ERROR.policy_denied).toBe('forbidden');
    expect(ACTION_ERROR_TO_TOOL_ERROR.self_action_refused).toBe('forbidden');
    expect(ACTION_ERROR_TO_TOOL_ERROR.audit_unavailable).toBe('audit_unavailable');
    expect(toolErrorFromAction('not_found')).toMatchObject({
      code: 'not_found',
      message: 'The target was not found. List the items again and use an id from that list.',
    });
  });

  it('unwraps ok outcomes and throws mapped errors', () => {
    expect(unwrapAction({ ok: true, value: 3 })).toBe(3);
    expect(() => unwrapAction({ code: 'conflict', message: 'dup', ok: false })).toThrow(
      McpToolError,
    );
  });
});

describe('logger redaction', () => {
  it('censors credential-bearing keys wherever they appear', () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _e, cb) {
        lines.push(String(chunk));
        cb();
      },
    });
    const log = createLogger({ destination: sink, level: 'info' });
    log.info(
      {
        authorization: 'Bearer SECRET-A',
        body: { confirm_token: 'SECRET-B', refresh_token: 'SECRET-C' },
        code: 'SECRET-D',
        code_verifier: 'SECRET-E',
        headers: { authorization: 'Bearer SECRET-F', cookie: 'SECRET-G' },
        req: { headers: { authorization: 'Bearer SECRET-H' } },
        token: 'SECRET-I',
      },
      'x',
    );
    const out = lines.join('');
    expect(out).not.toMatch(/SECRET-[A-I]/);
    expect(out).toContain('[redacted]');
    expect(REDACT_PATHS).toContain('confirm_token');
  });
});

describe('request meta', () => {
  it('accepts only safe request ids and uses the proxy-aware client IP', () => {
    expect(clientRequestIdFrom(new Headers({ 'x-request-id': 'abc-12345' }))).toBe('abc-12345');
    expect(clientRequestIdFrom(new Headers({ 'x-request-id': 'bad id' }))).toBeUndefined();
    // The audit request id is server-minted: a caller header never becomes it.
    const fixed = new Request('http://x/mcp', { headers: { 'x-request-id': 'abc-12345' } });
    const a = buildRequestMeta({ env: undefined, req: { raw: fixed } as never }, 0);
    const b = buildRequestMeta({ env: undefined, req: { raw: fixed } as never }, 0);
    expect(a.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.requestId).not.toBe(b.requestId);
    expect(a.clientRequestId).toBe('abc-12345');
    const req = new Request('http://x/mcp', {
      headers: { 'user-agent': 'ua/1', 'x-forwarded-for': '10.0.0.1, 203.0.113.9' },
    });
    const meta = buildRequestMeta({ env: undefined, req: { raw: req } as never }, 1);
    expect(meta.ip).toBe('203.0.113.9');
    expect(meta.userAgent).toBe('ua/1');
    // X-Real-IP is never trusted.
    const spoof = new Request('http://x/mcp', { headers: { 'x-real-ip': '1.2.3.4' } });
    expect(buildRequestMeta({ env: undefined, req: { raw: spoof } as never }, 0).ip).toBe(
      'unknown',
    );
  });
});

describe('/readyz', () => {
  it('is 200 only when both Postgres and S3 answer, and never leaks error text', async () => {
    const ok = readyzRoutes({ db: async () => undefined, s3: async () => undefined });
    expect((await ok.request('/readyz')).status).toBe(200);

    const bad = readyzRoutes({
      db: async () => undefined,
      s3: async () => {
        throw new Error('connect ECONNREFUSED 10.0.0.5:9000 secret-key');
      },
    });
    const res = await bad.request('/readyz');
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ checks: { db: 'ok', s3: 'fail' }, ok: false });
    expect(text).not.toContain('10.0.0.5');

    const slow = readyzRoutes(
      { db: () => new Promise(() => undefined), s3: async () => undefined },
      20,
    );
    expect((await slow.request('/readyz')).status).toBe(503);
  });
});

describe('app wiring', () => {
  function cfg() {
    return loadConfig({
      DATABASE_URL: 'postgresql://test:test@localhost:5432/test',
      INGEST_URL: 'http://ingest:4000',
      MCP_HMAC_KEY: 'x'.repeat(32),
      MCP_JWT_ED25519_PRIVATE_KEY: 'private',
      MCP_JWT_ED25519_PUBLIC_KEY: 'public',
      MCP_PUBLIC_URL: 'https://mcp.example.com',
      S3_ACCESS_KEY_ID: 'key',
      S3_BUCKET: 'transcripts',
      S3_ENDPOINT: 'http://object-store:9000',
      S3_SECRET_ACCESS_KEY: 'secret-secret-secret',
      TRUSTED_PROXY_COUNT: '1',
      WEB_PUBLIC_URL: 'https://observability.example.com',
    });
  }

  it('mounts /mcp and /readyz through createApp and serves a configured server end to end', async () => {
    const h = await makeMcpHarness();
    for (const t of allTestTools()) {
      h.registry.register(t);
    }
    configureMcp(h.deps);
    try {
      const app = createApp(cfg(), pino({ level: 'silent' }), {
        probes: { db: async () => undefined, s3: async () => undefined },
      });
      expect((await app.request('/readyz')).status).toBe(200);
      expect((await app.request('/health')).status).toBe(200);
      const unauth = await app.request('/mcp', {
        body: '{}',
        headers: {
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
        },
        method: 'POST',
      });
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get('www-authenticate')).toContain('resource_metadata=');
    } finally {
      resetMcpConfiguration();
    }
  });

  it('answers 503 from /mcp (not a crash) before configuration, and /health stays up', async () => {
    resetMcpConfiguration();
    const app = createApp(cfg(), pino({ level: 'silent' }), {
      probes: { db: async () => undefined, s3: async () => undefined },
    });
    expect((await app.request('/mcp', { method: 'POST' })).status).toBe(503);
    expect((await app.request('/health')).status).toBe(200);
  });

  it('uses the harness config shape (guards against config drift)', () => {
    expect(Object.keys(baseConfig()).sort()).toEqual(
      expect.arrayContaining(['mcp_hmac_key', 'web_public_url', 'trusted_proxy_count']),
    );
    expect(new Hono()).toBeDefined();
  });
});
