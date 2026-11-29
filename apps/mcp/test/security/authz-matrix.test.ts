import * as sessionsQ from '@ai-agents-observability/queries/sessions-queries';
import * as teamQ from '@ai-agents-observability/queries/team-queries';
import {
  ALL_TOOLS,
  type AnyToolMeta,
  requiredScopes,
  SCOPES,
  type Scope,
} from '@ai-agents-observability/schemas';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetTranscriptSearchCaps } from '../../src/tools/org/sessions';
import { resetActivePollLimits } from '../../src/tools/team/individual';
import { resultOf, toolNames } from '../server/harness';
import {
  ARGS,
  advance,
  classify,
  IDS,
  makeSecurityHarness,
  NON_SECURITY_FACTS,
  type Outcome,
  openSession,
  PEOPLE,
  type PersonKey,
  REACHED,
  type SecurityHarness,
  type Session,
  scopeString,
} from './fixtures';

vi.mock('@ai-agents-observability/queries/team-queries', async (orig) => ({
  ...(await orig<typeof import('@ai-agents-observability/queries/team-queries')>()),
  getMemberForTeam: vi.fn(),
  getMemberForTeamByUserId: vi.fn(),
}));
vi.mock('@ai-agents-observability/queries/sessions-queries', async (orig) => ({
  ...(await orig<typeof import('@ai-agents-observability/queries/sessions-queries')>()),
  getSessionOrgContext: vi.fn(),
}));

const TQ = vi.mocked(teamQ);
const SQ = vi.mocked(sessionsQ);

/** A team member who shares everything with the team (so only ROLE decides). */
const MEMBER_ROW = {
  canViewStats: true,
  canViewTranscripts: true,
  displayName: 'Ada',
  githubLogin: 'ada',
  role: 'MEMBER',
  userId: IDS.owner,
};
const SESSION_CTX = {
  displayName: 'Ada',
  ownerLogin: 'ada',
  ownerUserId: IDS.owner,
  shareTranscriptsWithOrg: false,
  transcriptS3Key: 'k/a.ndjson.zst',
};

let h: SecurityHarness;
const sessions = new Map<string, Session>();

beforeAll(async () => {
  h = await makeSecurityHarness();
});

beforeEach(() => {
  TQ.getMemberForTeam.mockResolvedValue(MEMBER_ROW as never);
  TQ.getMemberForTeamByUserId.mockResolvedValue(MEMBER_ROW as never);
  SQ.getSessionOrgContext.mockImplementation(
    async (id: string) => (id === IDS.sessionC ? null : SESSION_CTX) as never,
  );
});

async function sessionFor(who: PersonKey, scopes: readonly string[]): Promise<Session> {
  const key = `${who}|${scopeString(scopes)}`;
  let s = sessions.get(key);
  if (!s) {
    s = await openSession(h, PEOPLE[who].id, scopeString(scopes));
    sessions.set(key, s);
  }
  return s;
}

async function callTool(
  tool: AnyToolMeta,
  who: PersonKey,
  scopes: readonly string[],
  args: Record<string, unknown> = ARGS[tool.name] ?? {},
) {
  if (who === 'deactivated') {
    const m = await h.mint({
      scopes: scopeString(scopes),
      ttlSeconds: 86_400,
      userId: PEOPLE[who].id,
    });
    return h.call(m.token, 'no-session', tool.name, args);
  }
  const s = await sessionFor(who, scopes);
  resetActivePollLimits();
  resetTranscriptSearchCaps();
  advance(h, 11_000);
  return h.call(s.token, s.sessionId, tool.name, args);
}

// ── the oracle: access rule x principal, written out ─────────────────────────

const LEADS_OF_CORE: PersonKey[] = ['lead', 'maintainer'];
const GRANT_HOLDERS: PersonKey[] = ['grantActive'];

function expected(tool: AnyToolMeta, who: PersonKey, bypass: boolean): Outcome {
  if (who === 'deactivated') {
    return 'http401';
  }
  const denyNotFound: Outcome = 'tool:not_found';
  const denyForbidden: Outcome = 'tool:forbidden';
  switch (tool.access) {
    case 'any':
    case 'owner':
      return 'ok';
    case 'viewer':
      if (['admin', 'viewer', 'investigator'].includes(who)) {
        // org_search_transcripts narrows `viewer` to admins in its resolver (existence-hiding).
        return tool.name === 'org_search_transcripts' && who !== 'admin' ? denyNotFound : 'ok';
      }
      return denyForbidden;
    case 'requester':
      return ['admin', 'investigator'].includes(who) ? 'ok' : denyForbidden;
    case 'admin':
      return who === 'admin' ? 'ok' : denyForbidden;
    case 'lead_strict':
      return LEADS_OF_CORE.includes(who) ? 'ok' : denyNotFound;
    case 'lead': {
      if (tool.name === 'team_list') {
        // no team argument: any active lead of ANY team, or an admin
        return [...LEADS_OF_CORE, 'otherLead', 'admin'].includes(who) ? 'ok' : denyForbidden;
      }
      if (LEADS_OF_CORE.includes(who)) {
        return 'ok';
      }
      if (who === 'admin') {
        return tool.adminBypassScopes?.length && !bypass ? 'http403' : 'ok';
      }
      return denyNotFound;
    }
    case 'org_session':
      return who === 'admin' || GRANT_HOLDERS.includes(who) ? 'ok' : denyNotFound;
    default:
      throw new Error(`no oracle for access rule ${tool.access} (tool ${tool.name})`);
  }
}

const required = (tool: AnyToolMeta, bypass: boolean): Scope[] =>
  requiredScopes(tool, tool.input.parse(ARGS[tool.name]), {
    adminBypass: bypass,
    facts: NON_SECURITY_FACTS,
  });

const PRINCIPALS = Object.keys(PEOPLE).filter(
  (p) => p !== 'adminTwo' && p !== 'memberTwo',
) as PersonKey[];

describe('authorization matrix: every catalogued tool x every principal', () => {
  it('has an oracle rule for every access rule in the catalogue', () => {
    for (const t of ALL_TOOLS) {
      expect(() => expected(t, 'member', true), t.name).not.toThrow();
    }
  });

  for (const tool of ALL_TOOLS) {
    describe(tool.name, () => {
      it.each(PRINCIPALS)('principal %s holding exactly the tool scopes', async (who) => {
        const bypassScopes = required(tool, true);
        const exactScopes = required(tool, false);
        const callsBefore = h.probe.calls.length;
        const confirmations = h.db.rows('oAuthConfirmation').length;
        const audits = h.db.rows('auditLog').length;

        const res = await callTool(tool, who, exactScopes);
        const want = expected(tool, who, false);
        expect(classify(res), `${tool.name} as ${who}: ${res.raw.slice(0, 300)}`).toBe(want);

        if (want === 'ok') {
          if (tool.kind === 'write') {
            // confirm:false only previews: a confirmation row, and the handler is NOT run
            expect(res.structured?.status).toBe('preview');
            expect(h.db.rows('oAuthConfirmation').length).toBe(confirmations + 1);
            expect(h.probe.calls.length).toBe(callsBefore);
          } else {
            expect(h.probe.calls.length).toBe(callsBefore + 1);
          }
        } else {
          // A refusal has no side effects: no handler, no preview row, no audit row.
          expect(h.probe.calls.length).toBe(callsBefore);
          expect(h.db.rows('oAuthConfirmation').length).toBe(confirmations);
          expect(h.db.rows('auditLog').length).toBe(audits);
          expect(res.raw).not.toContain(REACHED);
        }
        if (want === 'http403') {
          expect(res.headers.get('www-authenticate')).toMatch(/error="insufficient_scope"/);
          expect(
            (res.rpc?.error?.data as { missing_scopes: string[] } | undefined)?.missing_scopes,
          ).toEqual(bypassScopes.filter((s) => !exactScopes.includes(s)));
        }
      });

      if (tool.adminBypassScopes?.length) {
        it('admin with the admin-bypass scope is allowed (individual-level team reads)', async () => {
          const res = await callTool(tool, 'admin', required(tool, true));
          expect(classify(res)).toBe(expected(tool, 'admin', true));
          expect(h.probe.calls.at(-1)?.accessPath).toBe('admin_bypass');
        });
        it('a real team lead does NOT need the admin-bypass scope', async () => {
          const res = await callTool(tool, 'lead', required(tool, false));
          expect(classify(res)).toBe('ok');
          expect(h.probe.calls.at(-1)?.accessPath).not.toBe('admin_bypass');
        });
      }

      it.each(['member', 'admin', 'viewer'] as PersonKey[])(
        'principal %s whose token lacks a required scope gets the 403 insufficient_scope challenge',
        async (who) => {
          // The static check runs BEFORE the role check; the admin-bypass scope is only
          // demanded of a caller whose access actually came through the bypass.
          const need = required(tool, false);
          const filler: Scope = need.includes('me:read') ? 'team:read' : 'me:read';
          // drop each required scope in turn: the challenge names exactly what is missing
          for (const dropped of new Set(need)) {
            const held = need.filter((s) => s !== dropped);
            const callsBefore = h.probe.calls.length;
            const res = await callTool(tool, who, held.length > 0 ? held : [filler]);
            expect(classify(res), `${tool.name} without ${dropped}`).toBe('http403');
            expect(res.headers.get('www-authenticate')).toContain('insufficient_scope');
            expect(res.headers.get('www-authenticate')).toContain(
              'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"',
            );
            const data = res.rpc?.error?.data as {
              missing_scopes: string[];
              required_scopes: string[];
            };
            // the static check names every missing STATIC scope; extras are decided later
            expect(data.missing_scopes).toContain(dropped);
            expect(res.raw).not.toContain(REACHED);
            expect(h.probe.calls.length).toBe(callsBefore);
          }
        },
      );
    });
  }
});

describe('authentication states: every tool answers the same 401 and never executes', () => {
  const states = [
    'no token',
    'malformed bearer',
    'revoked jti',
    'revoked family',
    'deactivated user',
    'wrong audience',
    'wrong issuer',
    'expired',
    'unknown token row',
  ] as const;

  it.each(states)('%s', async (state) => {
    const callsBefore = h.probe.calls.length;
    // one live session per state; tool calls then reuse it with a degraded credential
    const base = await openSession(h, PEOPLE.admin.id, scopeString(SCOPES));
    let token: string | undefined = base.token;
    switch (state) {
      case 'no token':
        token = undefined;
        break;
      case 'malformed bearer':
        token = 'not a token';
        break;
      case 'revoked jti':
        h.db.one('oAuthToken', (r) => r.id === base.jti).revokedAt = new Date();
        break;
      case 'revoked family':
        h.db.rows('oAuthToken').push({
          clientId: 'client-one',
          familyId: base.familyId,
          id: `refresh-${base.jti}`,
          kind: 'REFRESH',
          revokedAt: new Date(),
          revokedReason: 'revoked',
          userId: PEOPLE.admin.id,
        });
        break;
      case 'deactivated user': {
        const user = await h.mint({
          scopes: 'me:read',
          ttlSeconds: 3600,
          userId: PEOPLE.deactivated.id,
        });
        token = user.token;
        break;
      }
      case 'wrong audience':
        token = (
          await h.mint({
            aud: 'https://mcp.example.com/other',
            scopes: 'me:read',
            ttlSeconds: 3600,
            userId: PEOPLE.admin.id,
          })
        ).token;
        break;
      case 'wrong issuer':
        token = (
          await h.mint({
            iss: 'https://evil.example.com',
            scopes: 'me:read',
            ttlSeconds: 3600,
            userId: PEOPLE.admin.id,
          })
        ).token;
        break;
      case 'expired':
        token = (await h.mint({ scopes: 'me:read', ttlSeconds: 1, userId: PEOPLE.admin.id })).token;
        advance(h, 120_000); // past the 30 s verification skew
        break;
      case 'unknown token row':
        token = (
          await h.mint({ row: false, scopes: 'me:read', ttlSeconds: 3600, userId: PEOPLE.admin.id })
        ).token;
        break;
    }
    for (const tool of ALL_TOOLS) {
      const res = await h.post(
        {
          id: 9,
          jsonrpc: '2.0',
          method: 'tools/call',
          params: { arguments: ARGS[tool.name], name: tool.name },
        },
        { sessionId: base.sessionId, ...(token ? { token } : {}) },
      );
      expect(res.status, `${state} / ${tool.name}`).toBe(401);
      const challenge = res.headers.get('www-authenticate') ?? '';
      expect(challenge).toMatch(/^Bearer /);
      expect(challenge).toContain(
        'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"',
      );
      // never say WHY a token failed (probing oracle): same shape for every invalid state
      if (state !== 'no token') {
        expect(challenge).toContain('error="invalid_token"');
      } else {
        expect(challenge).not.toContain('error=');
      }
      expect(await res.text()).not.toContain(REACHED);
    }
    expect(h.probe.calls.length).toBe(callsBefore);
  });
});

describe('existence hiding (404 parity)', () => {
  const sameBody = (a: { errorBody?: unknown }, b: { errorBody?: unknown }) =>
    expect(a.errorBody).toEqual(b.errorBody);

  it.each(
    ALL_TOOLS.filter((t) => ['lead', 'lead_strict'].includes(t.access) && t.name !== 'team_list'),
  )(
    '$name: a team the caller may not see answers exactly like a team that does not exist',
    async (tool) => {
      const forbidden = await callTool(tool, 'member', required(tool, false));
      const missing = await callTool(tool, 'member', required(tool, false), {
        ...ARGS[tool.name],
        team: 'no-such-team',
      });
      expect(classify(forbidden)).toBe('tool:not_found');
      sameBody(forbidden, missing);
      // and the lead of ANOTHER team learns nothing either
      const other = await callTool(tool, 'otherLead', required(tool, false));
      sameBody(other, missing);
    },
  );

  it.each(ALL_TOOLS.filter((t) => t.access === 'org_session'))(
    '$name: a session the caller has no grant for answers exactly like a missing session',
    async (tool) => {
      const ids =
        tool.name === 'org_compare_sessions'
          ? { session_ids: [IDS.sessionA, IDS.sessionC] }
          : { session_id: IDS.sessionC };
      const missing = await callTool(tool, 'admin', required(tool, false), {
        ...ARGS[tool.name],
        ...ids,
      });
      const forbiddenIds =
        tool.name === 'org_compare_sessions'
          ? { session_ids: [IDS.sessionA, IDS.sessionB] }
          : { session_id: IDS.sessionA };
      const forbidden = await callTool(tool, 'investigator', required(tool, false), {
        ...ARGS[tool.name],
        ...forbiddenIds,
      });
      expect(classify(missing)).toBe('tool:not_found');
      expect(classify(forbidden)).toBe('tool:not_found');
      sameBody(forbidden, missing);
    },
  );

  it('an expired grant is exactly "no grant": access reverts with no code change', async () => {
    const tool = ALL_TOOLS.find((t) => t.name === 'org_get_session') as AnyToolMeta;
    expect(classify(await callTool(tool, 'grantActive', required(tool, false)))).toBe('ok');
    expect(classify(await callTool(tool, 'grantExpired', required(tool, false)))).toBe(
      'tool:not_found',
    );
    // a revoked grant behaves the same as an expired one
    const g = h.world.grants[0] as Record<string, unknown>;
    const was = g.revokedAt;
    g.revokedAt = new Date();
    expect(classify(await callTool(tool, 'grantActive', required(tool, false)))).toBe(
      'tool:not_found',
    );
    g.revokedAt = was;
  });

  it('an ex-lead (leftAt set) has no team access, even with the full scope set', async () => {
    for (const tool of ALL_TOOLS.filter(
      (t) => ['lead', 'lead_strict'].includes(t.access) && t.name !== 'team_list',
    )) {
      expect(classify(await callTool(tool, 'exLead', required(tool, true))), tool.name).toBe(
        'tool:not_found',
      );
    }
  });
});

describe('role changes apply on the next call (no cached role)', () => {
  it('demoting an ORG_ADMIN removes admin tools immediately; promoting adds them', async () => {
    const tool = ALL_TOOLS.find((t) => t.name === 'admin_get_settings') as AnyToolMeta;
    const user = h.db.one('user', (r) => r.id === PEOPLE.admin.id);
    expect(classify(await callTool(tool, 'admin', required(tool, false)))).toBe('ok');
    user.orgRole = 'MEMBER';
    expect(classify(await callTool(tool, 'admin', required(tool, false)))).toBe('tool:forbidden');
    user.orgRole = 'ORG_ADMIN';
    expect(classify(await callTool(tool, 'admin', required(tool, false)))).toBe('ok');
  });

  it('removing a lead from the team removes team tools immediately', async () => {
    const tool = ALL_TOOLS.find((t) => t.name === 'team_get_overview') as AnyToolMeta;
    expect(classify(await callTool(tool, 'lead', required(tool, false)))).toBe('ok');
    const membership = h.world.members.find((m) => m.userId === IDS.lead) as Record<
      string,
      unknown
    >;
    membership.leftAt = new Date();
    expect(classify(await callTool(tool, 'lead', required(tool, false)))).toBe('tool:not_found');
    membership.leftAt = null;
  });
});

describe('tools/list is a convenience filter that never over-promises', () => {
  it.each(PRINCIPALS.filter((p) => p !== 'deactivated'))('%s', async (who) => {
    const s = await sessionFor(who, SCOPES);
    const res = await h.list(s.token, s.sessionId);
    const listed = new Set(toolNames(res));
    expect(resultOf<{ tools: unknown[] }>(res).tools.length).toBe(listed.size);
    const role = PEOPLE[who].role;
    for (const tool of ALL_TOOLS) {
      const orgOk =
        tool.access === 'admin'
          ? role === 'ORG_ADMIN'
          : tool.access === 'requester'
            ? ['ORG_ADMIN', 'INVESTIGATOR'].includes(role)
            : tool.access === 'viewer'
              ? role !== 'MEMBER'
              : true;
      expect(listed.has(tool.name), `${who} / ${tool.name}`).toBe(orgOk);
    }
  });

  it('a token with only me:read lists no team, org, grants or admin tool', async () => {
    const s = await sessionFor('admin', ['me:read']);
    const listed = toolNames(await h.list(s.token, s.sessionId));
    expect(listed.length).toBeGreaterThan(0);
    for (const n of listed) {
      expect(n.startsWith('me_'), n).toBe(true);
    }
  });
});

// ── audit: fail closed (real access resolvers, stubbed handlers) ─────────────

const AUDITED_READS = ALL_TOOLS.filter((t) => t.audit === 'before_read');
/** Who may call each audited read in the matrix world. */
const caller = (t: AnyToolMeta): PersonKey =>
  t.access === 'lead' || t.access === 'lead_strict' ? 'lead' : 'admin';

describe('audited reads fail closed', () => {
  it('covers the audited reads of the catalogue', () => {
    expect(AUDITED_READS.length).toBeGreaterThanOrEqual(9);
  });

  it.each(AUDITED_READS)(
    '$name writes its audit row (MCP context) before data is returned',
    async (tool) => {
      const who = caller(tool);
      const s = await sessionFor(who, required(tool, true));
      const before = h.db.rows('auditLog').length;
      const res = await callTool(tool, who, required(tool, true));
      expect(classify(res)).toBe('ok');
      const rows = h.db.rows('auditLog').slice(before);
      expect(rows.length).toBeGreaterThanOrEqual(1);
      expect(rows.map((r) => r.action)).toContain(tool.auditAction);
      for (const row of rows) {
        expect(row.actorUserId).toBe(PEOPLE[who].id);
        const ctx = h.db.auditContexts.find((c) => c.auditLogId === row.id);
        expect(ctx, `${tool.name}: audit row without MCP context`).toBeDefined();
        expect(ctx?.channel).toBe('MCP');
        expect(ctx?.clientId).toBe('client-one');
        expect(ctx?.toolName).toBe(tool.name);
        expect(ctx?.tokenJti).toBe(s.jti);
      }
    },
  );

  it.each(AUDITED_READS)(
    '$name returns audit_unavailable and NO data when the audit insert fails',
    async (tool) => {
      const who = caller(tool);
      // a fresh token: VIEW_TRANSCRIPT is audited once per (actor, session, jti)
      const fresh = await openSession(h, PEOPLE[who].id, scopeString(required(tool, true)));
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
        const callsBefore = h.probe.calls.length;
        resetActivePollLimits();
        resetTranscriptSearchCaps();
        advance(h, 11_000);
        const res = await h.call(fresh.token, fresh.sessionId, tool.name, ARGS[tool.name]);
        expect(classify(res)).toBe('tool:audit_unavailable');
        expect(res.structured).toBeUndefined();
        expect(res.raw).not.toContain(REACHED);
        // Where the access decision carries the audit intent the row is awaited BEFORE the
        // handler runs, so the handler is never reached. (org_search_transcripts audits
        // from inside its handler; the pipeline still refuses to return its data.)
        if (tool.name !== 'org_search_transcripts') {
          expect(h.probe.calls.length).toBe(callsBefore);
        }
      } finally {
        // restore the FakeDb getter
        Reflect.deleteProperty(h.db, 'auditLog');
      }
    },
  );

  it('a before_read tool whose handler never audits is refused (no silent un-audited read)', async () => {
    const tool = ALL_TOOLS.find((t) => t.name === 'org_search_transcripts') as AnyToolMeta;
    const registered = h.registry.get(tool.name);
    expect(registered).toBeDefined();
    if (!registered) {
      return;
    }
    const original = registered.handler;
    // a handler that "forgets" the audit call
    (registered as { handler: unknown }).handler = async () => ({ items: [], truncated: false });
    try {
      const res = await callTool(tool, 'admin', required(tool, true));
      expect(classify(res)).toBe('tool:audit_unavailable');
      expect(res.structured).toBeUndefined();
    } finally {
      (registered as { handler: unknown }).handler = original;
    }
  });
});
