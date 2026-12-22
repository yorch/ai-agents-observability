import { ALL_TOOLS, SCOPES } from '@ai-agents-observability/schemas';
import { beforeEach, describe, expect, it } from 'vitest';

import { resetLastUsedThrottle } from '../../src/auth';
import { INTERNAL_ERROR_TEXT } from '../../src/server/errors';
import { rateRules } from '../../src/server/pipeline';
import { readRpc } from '../server/harness';
import {
  ARGS,
  advance,
  classify,
  HOSTILE,
  makeSecurityHarness,
  openSession,
  PEOPLE,
  READ_TOOLS,
  type SecurityHarness,
  type Session,
  sample,
  scopeString,
  WRITE_TOOLS,
} from './fixtures';

const ALL = scopeString(SCOPES);

async function harness(config: Parameters<typeof makeSecurityHarness>[0] = {}) {
  resetLastUsedThrottle();
  return makeSecurityHarness({ dropAccess: true, ...config });
}

/** A fresh ORG_ADMIN (so every role predicate passes) with its own rate buckets. */
async function freshAdmin(h: SecurityHarness): Promise<Session> {
  const id = crypto.randomUUID();
  h.addUser(id, 'ORG_ADMIN');
  return openSession(h, id, ALL);
}

const call = (h: SecurityHarness, s: Session, name: string, args: unknown = ARGS[name]) =>
  h.call(s.token, s.sessionId, name, args);

// ── rate classes ─────────────────────────────────────────────────────────────

describe('per-class rate limits apply to every tool of the class', () => {
  const LIMIT = 3;
  let h: SecurityHarness;

  beforeEach(async () => {
    h = await harness({
      config: {
        mcp_rate_tool_calls_per_min_user: 1000,
        mcp_rate_tool_expensive_per_min_user: LIMIT,
        mcp_rate_tool_writes_per_min_user: LIMIT,
        mcp_rate_transcript_bytes_per_10min_user: 131_072,
      },
    });
  });

  it('the catalogue uses exactly the four documented classes', () => {
    expect([...new Set(ALL_TOOLS.map((t) => t.limits.rate))].sort()).toEqual([
      'cheap',
      'expensive',
      'transcript',
      'write',
    ]);
    expect(Object.keys(rateRules(h.deps.config)).sort()).toEqual([
      'calls',
      'expensive',
      'transcript',
      'writes',
    ]);
  });

  it.each(ALL_TOOLS.filter((t) => t.limits.rate === 'expensive'))(
    '$name (expensive): allowed $LIMIT times a minute per user, then rate_limited with retry_after_s',
    async (tool) => {
      const s = await freshAdmin(h);
      for (let i = 0; i < LIMIT; i++) {
        expect(classify(await call(h, s, tool.name)), `call ${i + 1}`).toBe('ok');
      }
      const before = h.probe.calls.length;
      const over = await call(h, s, tool.name);
      expect(classify(over)).toBe('tool:rate_limited');
      expect(
        (over.errorBody?.error.data as { retry_after_s: number } | undefined)?.retry_after_s,
      ).toBeGreaterThan(0);
      expect(h.probe.calls.length).toBe(before); // the handler was not reached
      // the expensive budget is per USER: another user is unaffected
      const other = await freshAdmin(h);
      expect(classify(await call(h, other, tool.name))).toBe('ok');
      // and it refills with time
      advance(h, 61_000);
      expect(classify(await call(h, s, tool.name))).toBe('ok');
    },
  );

  it.each(WRITE_TOOLS)(
    '$name (write): previews and applies share the per-user write budget',
    async (tool) => {
      const s = await freshAdmin(h);
      for (let i = 0; i < LIMIT; i++) {
        expect(classify(await call(h, s, tool.name)), `call ${i + 1}`).toBe('ok');
      }
      const over = await call(h, s, tool.name);
      expect(classify(over)).toBe('tool:rate_limited');
      expect(h.db.rows('oAuthConfirmation').filter((r) => r.tool === tool.name)).toHaveLength(
        LIMIT,
      );
    },
  );

  it.each(ALL_TOOLS.filter((t) => t.limits.rate === 'transcript'))(
    '$name (transcript): bytes are reserved up front, so concurrent reads cannot exceed the window',
    async (tool) => {
      const s = await freshAdmin(h);
      let release: () => void = () => undefined;
      h.probe.hold = new Promise<void>((r) => {
        release = r;
      });
      h.probe.entered = 0;
      // distinct JSON-RPC ids: two in-flight requests of one session must not collide
      const first = h
        .post(
          {
            id: 41,
            jsonrpc: '2.0',
            method: 'tools/call',
            params: { arguments: ARGS[tool.name], name: tool.name },
          },
          { sessionId: s.sessionId, token: s.token },
        )
        .then(readRpc);
      while (h.probe.entered < 1) {
        await new Promise((r) => setTimeout(r, 1));
      }
      // a second read while the first holds its full-page reservation is refused
      const second = readRpc(
        await h.post(
          {
            id: 42,
            jsonrpc: '2.0',
            method: 'tools/call',
            params: { arguments: ARGS[tool.name], name: tool.name },
          },
          { sessionId: s.sessionId, token: s.token },
        ),
      );
      expect(classify(await second)).toBe('tool:rate_limited');
      release();
      expect(classify(await first)).toBe('ok');
      h.probe.hold = null;
      // the unused reservation was refunded: a read now succeeds again
      expect(classify(await call(h, s, tool.name))).toBe('ok');
    },
  );

  it('a transcript read larger than the whole window can never be served', async () => {
    const tiny = await harness({
      config: { mcp_rate_transcript_bytes_per_10min_user: 1024 },
    });
    const s = await freshAdmin(tiny);
    for (const tool of ALL_TOOLS.filter((t) => t.limits.rate === 'transcript')) {
      expect(classify(await call(tiny, s, tool.name)), tool.name).toBe('tool:rate_limited');
    }
    expect(tiny.probe.calls).toHaveLength(0);
  });

  it('the overall per-user call budget covers every class, including refused calls', async () => {
    const small = await harness({ config: { mcp_rate_tool_calls_per_min_user: 4 } });
    const member = openSession(small, PEOPLE.member.id, ALL);
    const s = await member;
    // a plain MEMBER hammering an admin tool is refused by role AND by budget
    const outcomes: string[] = [];
    for (let i = 0; i < 6; i++) {
      outcomes.push(classify(await call(small, s, 'admin_get_settings')));
    }
    expect(outcomes).toEqual([
      'tool:forbidden',
      'tool:forbidden',
      'tool:forbidden',
      'tool:forbidden',
      'tool:rate_limited',
      'tool:rate_limited',
    ]);
    // missing-scope probing spends the same budget
    const narrow = await openSession(small, PEOPLE.viewer.id, 'me:read');
    const probes: string[] = [];
    for (let i = 0; i < 6; i++) {
      probes.push(classify(await call(small, narrow, 'admin_get_settings')));
    }
    expect(probes.slice(0, 4)).toEqual(['http403', 'http403', 'http403', 'http403']);
    expect(probes.slice(4)).toEqual(['tool:rate_limited', 'tool:rate_limited']);
    // buckets are per user: someone else is fine, and a minute later so is the member
    expect(classify(await call(small, await freshAdmin(small), 'me_get_profile'))).toBe('ok');
    advance(small, 61_000);
    expect(classify(await call(small, s, 'me_get_profile'))).toBe('ok');
    expect(small.probe.calls.every((c) => c.tool === 'me_get_profile')).toBe(true);
  });
});

/** Put `cursor` in every `next_cursor` slot of a sample output. */
function withCursor(value: unknown, cursor: string): unknown {
  if (Array.isArray(value)) {
    return value.map((v) => withCursor(v, cursor));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        k === 'next_cursor' ? cursor : withCursor(v, cursor),
      ]),
    );
  }
  return value;
}

/** The first `next_cursor` found anywhere in a structured result. */
function cursorOf(value: unknown): string {
  if (Array.isArray(value)) {
    for (const v of value) {
      const found = cursorOf(v);
      if (found) {
        return found;
      }
    }
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'next_cursor' && typeof v === 'string') {
        return v;
      }
      const found = cursorOf(v);
      if (found) {
        return found;
      }
    }
  }
  return '';
}

describe('non-tool traffic of an authenticated caller', () => {
  // FINDING M24-05 (low): only `tools/call` is rate limited (prepareToolCall in
  // server/pipeline.ts spends `mcp:calls:<user>`); server/index.ts route() spends the
  // unauthenticated budget on FAILED authentication only. An authenticated caller can send
  // unlimited `initialize` (each builds an SDK Server plus transport and evicts their
  // own oldest session), `tools/list`, `ping` and notifications, each doing a database
  // round trip for bearer verification.
  it('FINDING M24-05: authenticated initialize/tools/list floods are rate limited', async () => {
    const h = await harness({
      config: { mcp_rate_initialize_per_min_user: 5, mcp_rate_protocol_per_min_user: 10 },
    });
    const s = await freshAdmin(h);
    const statuses: number[] = [];
    for (let i = 0; i < 60; i++) {
      statuses.push((await h.list(s.token, s.sessionId)).status);
    }
    for (let i = 0; i < 30; i++) {
      statuses.push((await h.init(s.token)).res.status);
    }
    expect(statuses).toContain(429);
  });
});

// ── cursors ──────────────────────────────────────────────────────────────────

const PAGED = READ_TOOLS.filter(
  (t) => 'cursor' in ((t.input as unknown as { shape: object }).shape ?? {}),
);

describe('cursors are signed, and bound to user, tool and filters', () => {
  let h: SecurityHarness;
  let a: Session;
  let b: Session;

  beforeEach(async () => {
    h = await harness();
    a = await openSession(h, PEOPLE.admin.id, ALL);
    b = await openSession(h, PEOPLE.adminTwo.id, ALL);
    // a handler that pages: it issues a cursor, and decodes the one it is given
    h.probe.readOutput = async (meta, ctx, input) => {
      const raw = input as { cursor?: string };
      if (raw.cursor) {
        await ctx.cursor.decode(raw.cursor);
      }
      return withCursor(sample(meta.output), await ctx.cursor.encode({ offset: 1 }));
    };
  });

  it('covers every paged tool of the catalogue', () => {
    expect(PAGED.length).toBeGreaterThanOrEqual(10);
  });

  /** A filter argument whose change must invalidate the cursor, if the tool has one. */
  function otherFilter(name: string): Record<string, unknown> | null {
    const args = ARGS[name] as Record<string, unknown>;
    for (const [k, v] of Object.entries(args)) {
      if (typeof v === 'string' && k !== 'cursor') {
        return { ...args, [k]: `${v}-other` };
      }
      if (typeof v === 'number' && k !== 'limit') {
        return { ...args, [k]: v + 1 };
      }
    }
    return null;
  }

  it.each(PAGED)('$name', async (tool) => {
    const first = await call(h, a, tool.name);
    expect(classify(first), first.raw.slice(0, 200)).toBe('ok');
    const cursor = cursorOf(first.structured);
    expect(cursor, `${tool.name} returned no next_cursor`).toMatch(/^v1\./);
    expect(cursor.length).toBeLessThanOrEqual(512);
    expect(cursor).not.toContain(PEOPLE.admin.id); // opaque: no user id in the clear
    const base = ARGS[tool.name] as Record<string, unknown>;

    // the issuing user, same tool, same filters: accepted, also with a different page size
    expect(classify(await call(h, a, tool.name, { ...base, cursor }))).toBe('ok');
    if ('limit' in ((tool.input as unknown as { shape: object }).shape ?? {})) {
      expect(classify(await call(h, a, tool.name, { ...base, cursor, limit: 2 }))).toBe('ok');
    }
    // another user replaying it
    expect(classify(await call(h, b, tool.name, { ...base, cursor }))).toBe('tool:invalid_input');
    // another tool (with a cursor of its own) replaying it
    const elsewhere = PAGED.find((t) => t.name !== tool.name);
    if (elsewhere) {
      const res = await call(h, a, elsewhere.name, { ...(ARGS[elsewhere.name] as object), cursor });
      expect(classify(res)).toBe('tool:invalid_input');
    }
    // changed filters
    const changed = otherFilter(tool.name);
    if (changed) {
      expect(classify(await call(h, a, tool.name, { ...changed, cursor }))).toBe(
        'tool:invalid_input',
      );
    }
    // tampering: flip one character in each of the three parts, truncation, garbage
    const [ver, body, tag] = cursor.split('.') as [string, string, string];
    const flip = (str: string, i: number) =>
      str.slice(0, i) + (str[i] === 'A' ? 'B' : 'A') + str.slice(i + 1);
    for (const bad of [
      `${ver}.${flip(body, body.length - 2)}.${tag}`,
      `${ver}.${body}.${flip(tag, 3)}`,
      `v2.${body}.${tag}`,
      `${ver}.${body}`,
      `${ver}.${body}.`,
      cursor.slice(0, -4),
      `${cursor}AAAA`,
      '.'.repeat(10),
      'not-a-cursor',
      HOSTILE.slice(0, 60),
    ]) {
      const res = await call(h, a, tool.name, { ...base, cursor: bad });
      expect(classify(res), bad.slice(0, 40)).toBe('tool:invalid_input');
      expect(res.raw).not.toContain(bad.slice(0, 20)); // not echoed
    }
    // a cursor is NOT a bearer of authority: it does not skip the role or scope checks
    const lowly = await openSession(h, PEOPLE.member.id, 'me:read');
    if (tool.scopes.some((s) => s !== 'me:read')) {
      const res = await h.call(lowly.token, lowly.sessionId, tool.name, { ...base, cursor });
      expect([403, 200]).toContain(res.status);
      expect(classify(res)).not.toBe('ok');
    }
    // expiry (1 hour)
    advance(h, 61 * 60_000);
    const stale = await call(h, a, tool.name, { ...base, cursor });
    expect(classify(stale)).toBe('tool:invalid_input');
  });

  it('a cursor for a user-bound page cannot be minted by the client: the key is the server secret', async () => {
    const other = await harness({
      config: { mcp_hmac_key: 'another-secret-another-secret-another-secret' },
    });
    const o = await openSession(other, PEOPLE.admin.id, ALL);
    other.probe.readOutput = async (meta, ctx) =>
      withCursor(sample(meta.output), await ctx.cursor.encode({ offset: 1 }));
    const foreign = await call(other, o, 'me_list_sessions');
    const cursor = cursorOf(foreign.structured);
    expect(
      classify(
        await call(h, a, 'me_list_sessions', { ...(ARGS.me_list_sessions as object), cursor }),
      ),
    ).toBe('tool:invalid_input');
  });
});

// ── logs ─────────────────────────────────────────────────────────────────────

describe('logs never carry credentials, codes, confirmation secrets or PII bodies', () => {
  let h: SecurityHarness;

  beforeEach(async () => {
    h = await harness();
  });

  const text = () => JSON.stringify(h.logs);

  it('stays free of every bearer and secret across success, denial, error and abuse paths', async () => {
    const secrets: string[] = [];
    const a = await openSession(h, PEOPLE.admin.id, ALL);
    const m = await openSession(h, PEOPLE.member.id, 'me:read me:write me:privacy');
    secrets.push(a.token, m.token, a.sessionId, m.sessionId);

    // tool calls whose arguments carry PII and free text
    const canary = (n: string) => `CANARY-${n}-${crypto.randomUUID()}`;
    const pii = {
      email: `${canary('email').toLowerCase()}@example.com`,
      justification: canary('justification'),
      name: canary('display-name'),
      note: canary('note'),
      query: canary('search-query'),
      reason: canary('reason'),
    };
    secrets.push(...Object.values(pii));
    await call(h, m, 'me_update_profile', { confirm: false, display_name: pii.name });
    await call(h, m, 'me_share_session', {
      confirm: false,
      days: 7,
      recipient_email: pii.email,
      session_id: ARGS.me_share_session?.session_id,
    });
    await call(h, m, 'me_submit_session_feedback', {
      confirm: false,
      note: pii.note,
      session_id: ARGS.me_submit_session_feedback?.session_id,
    });
    await call(h, m, 'me_search_transcripts', { query: pii.query });
    await call(h, a, 'grants_request', {
      confirm: false,
      justification: pii.justification,
      scope: 'SINGLE_SESSION',
      target_session_id: ARGS.grants_request?.target_session_id,
    });
    await call(h, a, 'org_get_session_transcript', {
      justification: pii.justification,
      session_id: ARGS.org_get_session_transcript?.session_id,
    });
    await call(h, m, 'me_request_account_deletion', {
      confirm: false,
      confirm_phrase: 'DELETE MY DATA',
      reason: pii.reason,
    });

    // confirmation tokens, approval URLs, applied and replayed
    const p = await call(h, m, 'me_update_profile', { confirm: false, display_name: pii.name });
    const token = (p.structured as { confirm_token: string }).confirm_token;
    secrets.push(token);
    await call(h, m, 'me_update_profile', {
      confirm: true,
      confirm_token: token,
      display_name: pii.name,
    });
    await call(h, m, 'me_update_profile', {
      confirm: true,
      confirm_token: token,
      display_name: pii.name,
    });
    await call(h, m, 'me_update_profile', {
      confirm: true,
      confirm_token: 'bad-token-'.repeat(4),
      display_name: pii.name,
    });
    secrets.push('bad-token-bad-token');

    // denial, invalid input, unknown tool, wrong scope, bad credentials, bad origin
    await call(h, m, 'admin_get_settings');
    await call(h, m, 'me_get_profile', { unexpected: pii.note });
    await call(h, m, 'me_get_usage_summary', { range: pii.note });
    await call(h, m, 'does_not_exist', { x: pii.note });
    const forged = `${a.token.slice(0, -6)}AAAAAA`;
    secrets.push(forged);
    await h.post({ id: 1, jsonrpc: '2.0', method: 'tools/list' }, { token: forged });
    await h.post(
      { id: 1, jsonrpc: '2.0', method: 'tools/list' },
      {
        headers: { Origin: 'https://evil.example' },
        token: a.token,
      },
    );
    await h.post(null, { raw: `{"bad json ${pii.note}`, sessionId: a.sessionId, token: a.token });
    await h.post(
      { id: 1, jsonrpc: '2.0', method: 'tools/list' },
      { sessionId: a.sessionId, token: m.token },
    );
    await h.request('/mcp', { headers: { Authorization: `Bearer ${a.token}` }, method: 'PUT' });

    const out = text();
    for (const secret of secrets) {
      expect(out, `log leaked ${secret.slice(0, 24)}...`).not.toContain(secret);
    }
    // and it logged something useful: ids, tool names and statuses, not bodies
    expect(h.logs.some((l) => l.msg === 'mcp.request' && l.tool === 'me_update_profile')).toBe(
      true,
    );
    expect(h.logs.some((l) => l.msg === 'mcp.insufficient_scope' || l.msg === 'mcp.denied')).toBe(
      true,
    );
    for (const line of h.logs) {
      expect(JSON.stringify(Object.keys(line))).not.toMatch(
        /authorization|token|cookie|body|args|arguments/i,
      );
    }
  });

  it('redacts credential-bearing keys wherever a call site might put them', () => {
    h.deps.logger.info(
      {
        authorization: 'Bearer LEAK1',
        code: 'LEAK2',
        code_verifier: 'LEAK3',
        confirm_token: 'LEAK4',
        headers: { authorization: 'Bearer LEAK5', cookie: 'cc_access=LEAK6' },
        nested: { access_token: 'LEAK7', refresh_token: 'LEAK8', token: 'LEAK9' },
        req: { headers: { authorization: 'Bearer LEAK10', 'set-cookie': 'x=LEAK11' } },
      },
      'probe',
    );
    expect(text()).not.toMatch(/LEAK\d/);
  });

  it('log lines carry the request id and caller ids so an incident can be traced', async () => {
    const a = await openSession(h, PEOPLE.admin.id, ALL);
    await call(h, a, 'me_get_profile');
    const line = h.logs.find((l) => l.msg === 'mcp.request' && l.tool === 'me_get_profile');
    expect(line).toMatchObject({
      client_id: 'client-one',
      http_method: 'POST',
      rpc_method: 'tools/call',
      status: 200,
      user_id: PEOPLE.admin.id,
    });
    expect(line?.request_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('an unexpected handler failure is logged by class and short message, and reaches the model as opaque', async () => {
    const a = await openSession(h, PEOPLE.admin.id, ALL);
    h.probe.failWith = new Error('connect ECONNREFUSED 10.1.2.3:5432');
    const res = await call(h, a, 'me_get_profile');
    expect(res.errorBody?.error).toMatchObject({ code: 'internal', message: INTERNAL_ERROR_TEXT });
    expect(res.raw).not.toContain('ECONNREFUSED');
    expect(h.logs.some((l) => l.msg === 'mcp.tool_failed')).toBe(true);
  });

  // FINDING M24-03 (low): safeError() (lib/logger.ts) logs the first 300 characters of ANY
  // thrown error's message verbatim, and `mcp.tool_failed` / `mcp.prepare_failed` /
  // `mcp.sdk_error` / `mcp.unhandled_error` all pass third-party errors through it. Prisma
  // and driver messages embed the bound parameters of the failing statement (an email, a
  // justification, a token hash), so a database error on a PII-bearing write puts that PII
  // in the log stream. The design says "no PII bodies in logs"; the redact list is keyed on
  // field NAMES and cannot see inside a message string.
  it('FINDING M24-03: an error whose message embeds a bound parameter does not put it in the logs', async () => {
    const a = await openSession(h, PEOPLE.admin.id, ALL);
    const pii = 'ada.lovelace.private@example.com';
    h.probe.failWith = new Error(
      `Invalid \`prisma.user.update()\` invocation: Unique constraint failed on (\`email\`) = '${pii}'`,
    );
    await call(h, a, 'me_get_profile');
    expect(text()).not.toContain(pii);
  });
});
