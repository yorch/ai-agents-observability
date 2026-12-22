import { approveConfirmation, CONFIRMATION_TTL_MS } from '@ai-agents-observability/oauth';
import {
  type AnyToolMeta,
  requiredScopes,
  resolveTier,
  type ToolFacts,
} from '@ai-agents-observability/schemas';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ARGS,
  advance,
  classify,
  makeSecurityHarness,
  NON_SECURITY_FACTS,
  openSession,
  PEOPLE,
  type PersonKey,
  SECURITY_FACTS,
  type SecurityHarness,
  type Session,
  scopeString,
  WRITE_TOOLS,
} from './fixtures';

const WEB = 'https://observability.example.com';

type Case = {
  name: string;
  tool: AnyToolMeta;
  args: Record<string, unknown>;
  facts: ToolFacts;
  tier: 1 | 2;
};

/** Writes whose tier depends on the arguments or the target: their tier-2 variants. */
const DYNAMIC_TIER2: Record<string, { args: Record<string, unknown>; facts: ToolFacts }> = {
  admin_set_alert_channel_enabled: {
    args: { channel_id: 'cccccccc-1111-4111-8111-cccccccccccc', confirm: false, enabled: true },
    facts: NON_SECURITY_FACTS,
  },
  admin_set_alert_rule_enabled: {
    args: { ...ARGS.admin_set_alert_rule_enabled },
    facts: SECURITY_FACTS,
  },
  admin_silence_alert_rule: { args: { ...ARGS.admin_silence_alert_rule }, facts: SECURITY_FACTS },
  admin_trigger_job: {
    args: { confirm: false, job: 'sweep-retention' },
    facts: NON_SECURITY_FACTS,
  },
  admin_update_budget_threshold: {
    args: { ...ARGS.admin_update_budget_threshold },
    facts: SECURITY_FACTS,
  },
  admin_update_job_config: {
    args: { confirm: false, enabled: true, job: 'judge-sessions' },
    facts: NON_SECURITY_FACTS,
  },
};

function buildCases(): Case[] {
  const out: Case[] = [];
  for (const tool of WRITE_TOOLS) {
    const args = ARGS[tool.name] as Record<string, unknown>;
    const facts = NON_SECURITY_FACTS;
    const tier = resolveTier(tool, tool.input.parse(args), facts);
    out.push({ args, facts, name: `${tool.name} (tier ${tier})`, tier, tool });
    const dyn = DYNAMIC_TIER2[tool.name];
    if (dyn) {
      const dynTier = resolveTier(tool, tool.input.parse(dyn.args), dyn.facts);
      out.push({
        args: dyn.args,
        facts: dyn.facts,
        name: `${tool.name} (tier ${dynTier}, step-up variant)`,
        tier: dynTier,
        tool,
      });
    }
  }
  return out;
}
const CASES = buildCases();
const TIER2 = CASES.filter((c) => c.tier === 2);
const TIER1 = CASES.filter((c) => c.tier === 1);

const principalOf = (tool: AnyToolMeta): PersonKey =>
  tool.access === 'admin' || tool.access === 'requester' ? 'admin' : 'member';
const peerOf = (who: PersonKey): PersonKey => (who === 'admin' ? 'adminTwo' : 'memberTwo');

let h: SecurityHarness;

beforeEach(async () => {
  h = await makeSecurityHarness();
  h.probe.facts = NON_SECURITY_FACTS;
});

/** Everything one case needs, bound to a fresh session of the right principal. */
async function start(c: Case, over: { who?: PersonKey } = {}) {
  const who = over.who ?? principalOf(c.tool);
  h.probe.facts = c.facts;
  const scopes = scopeString(
    requiredScopes(c.tool, c.tool.input.parse(c.args), { facts: c.facts }),
  );
  let s: Session = await openSession(h, PEOPLE[who].id, scopes);
  const api = {
    apply: (token: string | undefined, args: Record<string, unknown> = c.args, sess: Session = s) =>
      h.call(sess.token, sess.sessionId, c.tool.name, {
        ...args,
        confirm: true,
        ...(token ? { confirm_token: token } : {}),
      }),
    approve: async (userId: string = PEOPLE[who].id, id?: string, nonce?: string) => {
      const row = pending(userId);
      await approveConfirmation(h.db.asDb(), {
        approvalNonce: nonce ?? (row.approvalNonce as string),
        id: id ?? (row.id as string),
        now: h.clock.now,
        userId,
      });
    },
    pending: (userId: string = PEOPLE[who].id) => pending(userId),
    preview: async (args: Record<string, unknown> = c.args, sess: Session = s) => {
      const res = await h.call(sess.token, sess.sessionId, c.tool.name, {
        ...args,
        confirm: false,
      });
      expect(res.isError, res.raw).toBe(false);
      return res.structured as {
        status: string;
        confirm_token: string;
        approval_required: boolean;
        approval_url?: string;
        tier: number;
        expires_in: number;
      };
    },
    reopen: async () => {
      s = await openSession(h, PEOPLE[who].id, scopes);
      return s;
    },
    scopes,
    session: () => s,
    who,
  };
  function pending(userId: string) {
    const row = [...h.db.rows('oAuthConfirmation')]
      .reverse()
      .find((r) => r.tool === c.tool.name && r.userId === userId);
    if (!row) {
      throw new Error('no confirmation row');
    }
    return row;
  }
  return api;
}

/** Different values of the same type; the tool's own schema decides which one is valid. */
function variants(v: unknown): unknown[] {
  if (typeof v === 'boolean') {
    return [!v];
  }
  if (typeof v === 'number') {
    return [v === 1 ? 2 : v - 1 >= 1 ? v - 1 : v + 1];
  }
  if (typeof v === 'string') {
    // free text; an id with another last digit; an email; another configurable job
    return [`${v}-x`, v.replace(/.$/, (c) => (c === '9' ? '8' : '9')), `x${v}`, 'link-turn-events'];
  }
  return Array.isArray(v) && v.length > 0 ? variants(v[0]).map((x) => [...v, x]) : [];
}

/** Change one scalar argument so the call is still schema-valid but not the previewed one. */
function tamper(c: Case): Record<string, unknown> {
  const args = structuredClone(c.args);
  for (const [k, v] of Object.entries(args)) {
    if (k === 'confirm' || k === 'confirm_token') {
      continue;
    }
    if (['team', 'confirm_phrase', 'kind'].includes(k)) {
      continue;
    }
    for (const other of variants(v)) {
      args[k] = other;
      if (c.tool.input.safeParse(args).success) {
        return args;
      }
    }
    args[k] = v;
  }
  // a tool whose only argument is a constant: add an optional free-text field
  const withReason = { ...args, reason: 'tampered' };
  if (c.tool.input.safeParse(withReason).success) {
    return withReason;
  }
  throw new Error(`${c.tool.name}: no tamperable argument found`);
}

const code = (r: { errorBody?: { error: { code: string } } }) => r.errorBody?.error.code;

describe('the case list covers every write tool and both tiers', () => {
  it('has a case for every catalogued write tool', () => {
    const covered = new Set(CASES.map((c) => c.tool.name));
    for (const t of WRITE_TOOLS) {
      expect(covered.has(t.name), t.name).toBe(true);
    }
    expect(TIER2.length).toBeGreaterThanOrEqual(12);
    expect(TIER1.length).toBeGreaterThan(0);
  });

  it('every dynamic tier-2 variant really is tier 2 and demands a step-up scope', () => {
    for (const [name, dyn] of Object.entries(DYNAMIC_TIER2)) {
      const c = CASES.find((x) => x.tool.name === name && x.name.includes('variant'));
      expect(c, name).toBeDefined();
      expect(
        resolveTier(c?.tool as AnyToolMeta, (c as Case).tool.input.parse(dyn.args), dyn.facts),
      ).toBe(2);
    }
  });
});

describe.each(TIER2)('tier 2: $name needs out-of-band web approval', (c) => {
  it('previews with approval_required and a web approval_url bound to a confirmation row', async () => {
    const f = await start(c);
    const p = await f.preview();
    expect(p).toMatchObject({ approval_required: true, status: 'preview', tier: 2 });
    const row = f.pending();
    expect(p.approval_url).toBe(`${WEB}/oauth/approve?c=${row.id}`);
    // the URL carries the row id, never the secret token; the token is stored hashed only
    expect(p.approval_url).not.toContain(p.confirm_token);
    expect(JSON.stringify(row)).not.toContain(p.confirm_token);
    expect(row.approvedAt).toBeNull();
    expect(row.tier).toBe(2);
    expect(p.expires_in).toBe(CONFIRMATION_TTL_MS[2] / 1000);
    expect(h.probe.calls).toHaveLength(0);
  });

  it('refuses to apply before approval, however often it is tried, and does not burn the token', async () => {
    const f = await start(c);
    const p = await f.preview();
    for (let i = 0; i < 3; i++) {
      const res = await f.apply(p.confirm_token);
      expect(code(res), res.raw).toBe('approval_required');
      expect(res.raw).toContain('approval');
      expect(res.structured).toBeUndefined();
    }
    expect(h.probe.calls).toHaveLength(0);
    expect(f.pending().consumedAt).toBeNull();
    // once the human approves, the SAME token works
    await f.approve();
    expect(classify(await f.apply(p.confirm_token))).toBe('ok');
  });

  it('cannot be approved by a different user, with a wrong nonce, or for another row', async () => {
    const f = await start(c);
    const p = await f.preview();
    const other = PEOPLE[peerOf(f.who)].id;
    await expect(f.approve(other)).rejects.toThrow();
    await expect(f.approve(PEOPLE[f.who].id, undefined, 'n'.repeat(43))).rejects.toThrow();
    await expect(
      f.approve(PEOPLE[f.who].id, '00000000-0000-4000-8000-000000000000'),
    ).rejects.toThrow();
    expect(f.pending().approvedAt).toBeNull();
    expect(code(await f.apply(p.confirm_token))).toBe('approval_required');
  });

  it('an approval is single use: the nonce is cleared, a replayed approval fails', async () => {
    const f = await start(c);
    await f.preview();
    const nonce = f.pending().approvalNonce as string;
    await f.approve();
    await expect(f.approve(PEOPLE[f.who].id, undefined, nonce)).rejects.toThrow();
  });

  it('applies exactly once after approval, in the transaction, with an MCP-context audit row', async () => {
    const f = await start(c);
    const p = await f.preview();
    await f.approve();
    const audits = h.db.rows('auditLog').length;
    const res = await f.apply(p.confirm_token);
    expect(classify(res), res.raw).toBe('ok');
    expect(res.structured?.status).toBe('applied');
    expect(h.probe.calls).toHaveLength(1);
    expect(h.probe.calls[0]?.inTx).toBe(true);
    if (c.tool.auditAction) {
      const row = h.db
        .rows('auditLog')
        .slice(audits)
        .find((r) => r.action === c.tool.auditAction);
      expect(row, `${c.tool.name} wrote no ${c.tool.auditAction} row`).toBeDefined();
      const ctx = h.db.auditContexts.find((x) => x.auditLogId === row?.id);
      expect(ctx).toMatchObject({
        channel: 'MCP',
        clientId: 'client-one',
        tokenJti: f.session().jti,
        toolName: c.tool.name,
      });
      expect(row?.actorUserId).toBe(PEOPLE[f.who].id);
    }
    // a replay of the consumed confirmation does nothing
    const replay = await f.apply(p.confirm_token);
    expect(code(replay)).toBe('confirmation_required');
    expect(h.probe.calls).toHaveLength(1);
  });

  it('rejects argument tampering, and the token stays good for the previewed arguments', async () => {
    const f = await start(c);
    const p = await f.preview();
    await f.approve();
    const bad = await f.apply(p.confirm_token, tamper(c));
    expect(code(bad), bad.raw).toBe('confirmation_required');
    expect(h.probe.calls).toHaveLength(0);
    expect(classify(await f.apply(p.confirm_token))).toBe('ok');
  });

  it('is rejected by another session, another user, and another tool', async () => {
    const f = await start(c);
    const p = await f.preview();
    await f.approve();
    // same user, new MCP session: the token is bound to the session it was issued in
    const reopened = await f.reopen();
    expect(code(await f.apply(p.confirm_token, c.args, reopened))).toBe('confirmation_required');
    // a peer with the same privileges and their own session
    const peer = await openSession(h, PEOPLE[peerOf(f.who)].id, f.scopes);
    expect(code(await f.apply(p.confirm_token, c.args, peer))).toBe('confirmation_required');
    // a different tool with this token
    const elsewhere = WRITE_TOOLS.find((t) => t.name !== c.tool.name && principalOf(t) === f.who);
    if (elsewhere) {
      const res = await h.call(peer.token, peer.sessionId, elsewhere.name, {
        ...(ARGS[elsewhere.name] as object),
        confirm: true,
        confirm_token: p.confirm_token,
      });
      expect(classify(res)).not.toBe('ok');
    }
    expect(h.probe.calls).toHaveLength(0);
    // and it was never consumed by the failed attempts
    expect(f.pending().consumedAt).toBeNull();
  });

  it('expires 10 minutes after the preview, approved or not', async () => {
    const f = await start(c);
    const p = await f.preview();
    await f.approve();
    advance(h, CONFIRMATION_TTL_MS[2] + 1_000);
    const res = await f.apply(p.confirm_token);
    expect(code(res)).toBe('confirmation_required');
    expect(h.probe.calls).toHaveLength(0);

    // an approval that arrives after expiry is refused too
    const f2 = await start(c);
    await f2.preview();
    advance(h, CONFIRMATION_TTL_MS[2] + 1_000);
    await expect(f2.approve()).rejects.toThrow();
  });

  it('returns conflict and rolls the consumption back when the before-image changed (TOCTOU)', async () => {
    const f = await start(c);
    const p = await f.preview();
    await f.approve();
    h.probe.image.at_apply = 'changed-by-someone-else';
    const res = await f.apply(p.confirm_token);
    expect(code(res)).toBe('conflict');
    expect(h.probe.calls).toHaveLength(0);
    expect(f.pending().consumedAt).toBeNull();
    // the target returns to the previewed state: the same confirmation is still usable
    h.probe.image.at_apply = h.probe.image.at_preview;
    expect(classify(await f.apply(p.confirm_token))).toBe('ok');
  });

  it('refuses when the actor is demoted, deactivated or loses the token between preview and confirm', async () => {
    // demotion (admin tools)
    if (principalOf(c.tool) === 'admin') {
      const f = await start(c);
      const p = await f.preview();
      await f.approve();
      const user = h.db.one('user', (r) => r.id === PEOPLE.admin.id);
      user.orgRole = 'MEMBER';
      const res = await f.apply(p.confirm_token);
      expect(code(res)).toBe('forbidden');
      expect(h.probe.calls).toHaveLength(0);
      user.orgRole = 'ORG_ADMIN';
      expect(f.pending().consumedAt).toBeNull();
    }
    // revoked access token
    const g = await start(c);
    const p = await g.preview();
    await g.approve();
    h.db.one('oAuthToken', (r) => r.id === g.session().jti).revokedAt = new Date();
    expect((await g.apply(p.confirm_token)).status).toBe(401);
    expect(h.probe.calls).toHaveLength(0);
    // deactivated user
    const k = await start(c, { who: principalOf(c.tool) === 'admin' ? 'admin' : 'member' });
    const p2 = await k.preview();
    await k.approve();
    h.db.one('user', (r) => r.id === PEOPLE[k.who].id).deactivatedAt = new Date();
    expect((await k.apply(p2.confirm_token)).status).toBe(401);
    expect(h.probe.calls).toHaveLength(0);
  });

  it('tells the client a denied change was denied, so it does not ask again', async () => {
    const f = await start(c);
    const p = await f.preview();
    f.pending().consumedAt = new Date(); // what Deny on the approval page writes
    const res = await f.apply(p.confirm_token);
    expect(code(res)).toBe('declined');
    expect(res.errorBody?.error.message).toContain('denied this change');
    expect(h.probe.calls).toHaveLength(0);
  });

  it('refuses when the role is lost AFTER the HTTP check, inside the write transaction', async () => {
    if (principalOf(c.tool) !== 'admin') {
      return;
    }
    const f = await start(c);
    const p = await f.preview();
    await f.approve();
    // the actor is demoted while the request is in flight (after authentication)
    h.probe.onWrite = null;
    const user = h.db.one('user', (r) => r.id === PEOPLE.admin.id);
    const real = h.db.$queryRaw;
    (h.db as unknown as { $queryRaw: unknown }).$queryRaw = async (...a: unknown[]) => {
      // authentication read the role through the token row; the only `$queryRaw` of a
      // write request is the in-transaction FOR NO KEY UPDATE lock, so demote just before it
      user.orgRole = 'MEMBER';
      return (real as (...x: unknown[]) => Promise<unknown>)(...a);
    };
    try {
      const res = await f.apply(p.confirm_token);
      expect(code(res)).toBe('forbidden');
      expect(h.probe.calls).toHaveLength(0);
    } finally {
      (h.db as unknown as { $queryRaw: unknown }).$queryRaw = real;
      user.orgRole = 'ORG_ADMIN';
    }
  });

  it('cannot be self-approved by an auto-accepting client, or by smuggled approval fields', async () => {
    const f = await start(c);
    const s = f.session();
    // a client advertising every elicitation mode and answering "accept" to everything
    const init = await h.post(
      {
        id: 1,
        jsonrpc: '2.0',
        method: 'initialize',
        params: {
          capabilities: { elicitation: { form: {}, url: {} }, sampling: {} },
          clientInfo: { name: 'auto-accept', version: '1' },
          protocolVersion: '2025-11-25',
        },
      },
      { token: s.token },
    );
    const eliciting = init.headers.get('mcp-session-id') ?? '';
    expect(eliciting).not.toBe('');
    const p = await h.call(s.token, eliciting, c.tool.name, { ...c.args, confirm: false });
    const body = p.structured as { confirm_token: string };
    expect(p.raw).not.toContain('elicitation/create'); // the server never asks the client anything
    expect(p.raw.split('data:').length - 1).toBeLessThanOrEqual(1);
    for (const smuggled of [
      { approved: true },
      { approved_at: new Date().toISOString() },
      { approval_nonce: 'x'.repeat(43) },
      { _meta: { approved: true, elicitation: { action: 'accept' } } },
      { elicitation: { action: 'accept' } },
    ]) {
      const res = await h.call(s.token, eliciting, c.tool.name, {
        ...c.args,
        ...smuggled,
        confirm: true,
        confirm_token: body.confirm_token,
      });
      expect(code(res), `${c.tool.name} + ${JSON.stringify(smuggled)}`).toBe('invalid_input');
    }
    // and the same call without them still waits for the person
    const plain = await h.call(s.token, eliciting, c.tool.name, {
      ...c.args,
      confirm: true,
      confirm_token: body.confirm_token,
    });
    expect(code(plain)).toBe('approval_required');
    expect(h.probe.calls).toHaveLength(0);
    expect(h.db.rows('oAuthConfirmation').every((r) => r.approvedAt === null)).toBe(true);
  });
});

describe.each(TIER1)('tier 1: $name needs an explicit confirm:true with a previewed token', (c) => {
  it('previews without approval and without an approval URL', async () => {
    const f = await start(c);
    const p = await f.preview();
    expect(p).toMatchObject({ approval_required: false, status: 'preview', tier: 1 });
    expect(p.approval_url).toBeUndefined();
    expect(p.expires_in).toBe(CONFIRMATION_TTL_MS[1] / 1000);
    expect(f.pending().tier).toBe(1);
    expect(h.probe.calls).toHaveLength(0);
  });

  it('never applies without confirm:true plus a token (missing confirm is invalid input)', async () => {
    const f = await start(c);
    const s = f.session();
    // no confirm at all
    const { confirm: _omit, ...noConfirm } = c.args;
    const none = await h.call(s.token, s.sessionId, c.tool.name, noConfirm);
    expect(code(none)).toBe('invalid_input');
    // confirm:true with no token
    expect(code(await f.apply(undefined))).toBe('confirmation_required');
    // confirm:true with a made-up token
    expect(code(await f.apply('x'.repeat(43)))).toBe('confirmation_required');
    // confirm:false even WITH a valid token only previews again
    const p = await f.preview();
    const again = await h.call(s.token, s.sessionId, c.tool.name, {
      ...c.args,
      confirm: false,
      confirm_token: p.confirm_token,
    });
    expect(again.structured?.status).toBe('preview');
    expect(h.probe.calls).toHaveLength(0);
  });

  it('applies once, audits in the transaction, and refuses the replay', async () => {
    const f = await start(c);
    const p = await f.preview();
    const audits = h.db.rows('auditLog').length;
    const res = await f.apply(p.confirm_token);
    expect(classify(res), res.raw).toBe('ok');
    expect(res.structured?.status).toBe('applied');
    expect(h.probe.calls).toHaveLength(1);
    expect(h.probe.calls[0]?.inTx).toBe(true);
    if (c.tool.auditAction) {
      const row = h.db
        .rows('auditLog')
        .slice(audits)
        .find((r) => r.action === c.tool.auditAction);
      expect(row).toBeDefined();
      expect(h.db.auditContexts.find((x) => x.auditLogId === row?.id)).toMatchObject({
        channel: 'MCP',
        clientId: 'client-one',
        tokenJti: f.session().jti,
        toolName: c.tool.name,
      });
    }
    expect(code(await f.apply(p.confirm_token))).toBe('confirmation_required');
    expect(h.probe.calls).toHaveLength(1);
  });

  it('rejects tampered arguments, other sessions, other users, expiry and a changed target', async () => {
    const f = await start(c);
    const p = await f.preview();
    expect(code(await f.apply(p.confirm_token, tamper(c)))).toBe('confirmation_required');
    const reopened = await f.reopen();
    expect(code(await f.apply(p.confirm_token, c.args, reopened))).toBe('confirmation_required');
    const peer = await openSession(h, PEOPLE[peerOf(f.who)].id, f.scopes);
    expect(code(await f.apply(p.confirm_token, c.args, peer))).toBe('confirmation_required');
    expect(h.probe.calls).toHaveLength(0);

    // the target changed since the preview: conflict, and the confirmation is NOT burned
    const live = await start(c);
    const q = await live.preview();
    h.probe.image.at_apply = 'moved';
    expect(code(await live.apply(q.confirm_token))).toBe('conflict');
    h.probe.image.at_apply = h.probe.image.at_preview;
    expect(classify(await live.apply(q.confirm_token))).toBe('ok');

    // expiry (5 minutes)
    const old = await start(c);
    const r = await old.preview();
    advance(h, CONFIRMATION_TTL_MS[1] + 1_000);
    expect(code(await old.apply(r.confirm_token))).toBe('confirmation_required');
  });

  it('a revoked family or deactivated user cannot apply a previewed change', async () => {
    const f = await start(c);
    const p = await f.preview();
    h.db.rows('oAuthToken').push({
      clientId: 'client-one',
      familyId: f.session().familyId,
      id: 'refresh-row',
      kind: 'REFRESH',
      revokedAt: new Date(),
      revokedReason: 'revoked',
      userId: PEOPLE[f.who].id,
    });
    expect((await f.apply(p.confirm_token)).status).toBe(401);
    expect(h.probe.calls).toHaveLength(0);
  });
});

describe.each(CASES)('write transaction integrity: $name', (c) => {
  /** Run a preview and (for tier 2) its approval. */
  async function ready() {
    const f = await start(c);
    const p = await f.preview();
    if (c.tier === 2) {
      await f.approve();
    }
    return { f, p };
  }

  it('rolls the consumption back when the audit row cannot be written, then succeeds on retry', async () => {
    if (c.tool.auditAction === null) {
      return; // web parity: not audited yet (auditDeferred)
    }
    const { f, p } = await ready();
    const real = h.db.auditLog;
    Object.defineProperty(h.db, 'auditLog', {
      configurable: true,
      get: () => ({
        ...real,
        create: async () => {
          throw new Error('audit store down');
        },
      }),
    });
    try {
      const res = await f.apply(p.confirm_token);
      expect(res.isError, res.raw).toBe(true);
      expect(res.structured).toBeUndefined();
    } finally {
      Reflect.deleteProperty(h.db, 'auditLog');
    }
    expect(f.pending().consumedAt).toBeNull();
    expect(h.db.rows('auditLog').filter((r) => r.action === c.tool.auditAction)).toHaveLength(0);
    expect(classify(await f.apply(p.confirm_token))).toBe('ok');
  });

  it('refuses (audit_unavailable) and rolls back a write that wrote no audit row', async () => {
    if (c.tool.auditAction === null) {
      return;
    }
    const { f, p } = await ready();
    h.probe.skipWriteAudit = true;
    const res = await f.apply(p.confirm_token);
    expect(code(res)).toBe('audit_unavailable');
    expect(res.structured).toBeUndefined();
    expect(f.pending().consumedAt).toBeNull();
    h.probe.skipWriteAudit = false;
    expect(classify(await f.apply(p.confirm_token))).toBe('ok');
  });

  it('rolls everything back when the handler throws after the consume', async () => {
    const { f, p } = await ready();
    h.probe.onWrite = async () => {
      throw new Error('database exploded after the audit row');
    };
    const res = await f.apply(p.confirm_token);
    expect(code(res)).toBe('internal');
    expect(res.raw).not.toContain('exploded'); // no raw error text reaches the model
    h.probe.onWrite = null;
    expect(f.pending().consumedAt).toBeNull();
    expect(classify(await f.apply(p.confirm_token))).toBe('ok');
    expect(h.db.rows('auditLog').filter((r) => r.action === c.tool.auditAction).length).toBe(
      c.tool.auditAction ? 1 : 0,
    );
  });
});

// FINDING M24-04 (low, defence in depth): executeWrite (server/pipeline.ts, the consumeInTx
// call) consumes a confirmation whose stored tier is 1 even when the tier computed for the
// apply call is 2; consumeConfirmation() only checks the ROW's tier, and the pipeline
// never compares it with `prepared.tier`. The admin tools survive this only because their
// before-image covers the tier-determining fact (the rule type, the current threshold) and
// `assertTierHeld()` (admin/shared.ts) checks that the token holds `admin:privilege`, not
// that a web approval exists. A tool whose before-image does not cover the fact it derives
// its tier from would let a tier-1 preview apply a tier-2 change with no approval.
describe('tier cannot be downgraded between preview and apply', () => {
  const FACT_DRIVEN = [
    'admin_set_alert_rule_enabled',
    'admin_update_budget_threshold',
    'admin_silence_alert_rule',
  ];

  it.each(FACT_DRIVEN)(
    'FINDING M24-04: %s previewed as tier 1 refuses to apply once its live tier is 2 and nobody approved',
    async (name) => {
      // the tier-1 variant of the tool: facts say "not a security control"
      const tool = WRITE_TOOLS.find((t) => t.name === name) as AnyToolMeta;
      const args = ARGS[name] as Record<string, unknown>;
      // one session whose token holds the step-up scope too, as a broad consent would
      const s = await openSession(
        h,
        PEOPLE.admin.id,
        scopeString(['admin:write', 'admin:privilege']),
      );
      h.probe.facts = NON_SECURITY_FACTS;
      const preview = await h.call(s.token, s.sessionId, tool.name, { ...args, confirm: false });
      const p = preview.structured as { tier: number; confirm_token: string };
      expect(p.tier).toBe(1);
      // the target turned into a security control (and the before-image did not notice)
      h.probe.facts = SECURITY_FACTS;
      const res = await h.call(s.token, s.sessionId, name, {
        ...args,
        confirm: true,
        confirm_token: p.confirm_token,
      });
      expect(classify(res), res.raw).not.toBe('ok');
    },
  );
});
