import { beforeEach, describe, expect, it, vi } from 'vitest';

// Differential harness for the web transcript routes (docs/mcp/REVIEW-access.md F9).
//
// Each route used to carry its own access rule inline; the MCP tools use the shared
// decisions in `@ai-agents-observability/access`. This suite runs, over the FULL
// matrix of caller / membership / opt-in / justification / grant / audit states:
//
//   LEGACY  the verbatim pre-refactor route (test/fixtures/legacy-*.ts)
//   CURRENT the route as it ships (now delegating to the shared decisions)
//   SHARED  the `@ai-agents-observability/access` decision evaluated directly
//
// and requires CURRENT === LEGACY on status, body, headers, audit rows written (fail
// closed), and S3 reads, and SHARED agrees with LEGACY on allow/deny. A hand-written
// decision table (`expected*`) documents the rule in one place. If any route is ever
// made more or less permissive, one of these three fails.

const mocks = vi.hoisted(() => ({
  auditCalls: [] as unknown[],
  auditOk: true,
  currentUser: vi.fn(),
  db: {
    accessGrant: { findMany: vi.fn() },
    session: { findFirst: vi.fn() },
    team: { findUnique: vi.fn() },
    teamMember: { findUnique: vi.fn() },
  },
  getMemberForTeam: vi.fn(),
  getSessionOrgContext: vi.fn(),
  listActiveTeamSessions: vi.fn(),
  resolveTeamVisibility: vi.fn(),
  s3Keys: [] as string[],
  streamTranscript: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  notFound: vi.fn(),
  redirect: vi.fn(),
  unstable_rethrow: vi.fn(),
}));
vi.mock('@/lib/auth', () => ({
  currentUser: mocks.currentUser,
  redirectToLogin: vi.fn(),
}));
vi.mock('@/lib/prisma', () => ({
  getAllRunsPrisma: () => mocks.db,
  getPrisma: () => mocks.db,
}));
vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));
vi.mock('@/lib/s3', () => ({
  getS3Client: () => ({}),
  streamTranscript: mocks.streamTranscript,
}));
vi.mock('@/lib/team-queries', () => ({
  getMemberForTeam: mocks.getMemberForTeam,
  listActiveTeamSessions: mocks.listActiveTeamSessions,
  resolveTeamVisibility: mocks.resolveTeamVisibility,
}));
vi.mock('@/lib/sessions-queries', () => ({ getSessionOrgContext: mocks.getSessionOrgContext }));
vi.mock('@/lib/audit', async () => {
  const access = await import('@ai-agents-observability/access');
  return {
    AuditAction: {
      VIEW_SESSION: 'VIEW_SESSION',
      VIEW_TRANSCRIPT: 'VIEW_TRANSCRIPT',
    },
    normalizeJustification: access.normalizeJustification,
    writeAuditLog: async (params: unknown) => {
      mocks.auditCalls.push(JSON.parse(JSON.stringify(params)));
      return mocks.auditOk;
    },
  };
});

import {
  decideMemberTranscriptAccess,
  decideOrgSessionAccess,
  decideOrgTranscriptContent,
  resolveTeamAccess,
} from '@ai-agents-observability/access';
import type { NextRequest } from 'next/server';

import { GET as orgGet } from '../src/app/api/org/transcripts/[id]/route';
import { GET as teamTranscriptGet } from '../src/app/api/team/[slug]/member/[login]/transcripts/[id]/route';
import {
  __clearViewingAudits,
  GET as teamStreamGet,
} from '../src/app/api/team/[slug]/sessions/stream/route';
import { GET as legacyOrgGet } from './fixtures/legacy-org-transcript-route';
import { GET as legacyStreamGet } from './fixtures/legacy-team-stream-route';
import { GET as legacyTeamGet } from './fixtures/legacy-team-transcript-route';

const ORG_ROLES = ['MEMBER', 'VIEWER_AGGREGATE', 'INVESTIGATOR', 'ORG_ADMIN'] as const;
type OrgRoleT = (typeof ORG_ROLES)[number];

// Membership of the ACTOR in the requested team. "other team" is `none` here: a
// membership row is keyed by (team, user), so belonging to a different team is
// indistinguishable from no row for this team.
const MEMBERSHIPS = ['none', 'left_MEMBER', 'left_LEAD', 'MEMBER', 'LEAD', 'MAINTAINER'] as const;
type MembershipT = (typeof MEMBERSHIPS)[number];

const ACTOR = 'actor-1';
const OWNER = 'owner-1';
const TEAM_ID = 'team-1';
const SLUG = 'eng';

type Outcome = {
  audit: unknown[];
  body: string;
  contentType: string | null;
  s3: string[];
  status: number;
};

function membershipRow(m: MembershipT) {
  if (m === 'none') {
    return null;
  }
  if (m.startsWith('left_')) {
    return { leftAt: new Date(0), roleInTeam: m.slice(5) };
  }
  return { leftAt: null, roleInTeam: m };
}

function resetMocks() {
  vi.clearAllMocks();
  __clearViewingAudits();
  mocks.auditCalls.length = 0;
  mocks.auditOk = true;
  mocks.s3Keys.length = 0;
  mocks.streamTranscript.mockImplementation(async (_c: unknown, key: string) => {
    mocks.s3Keys.push(key);
    return new Blob(['{"line":1}\n']).stream();
  });
  mocks.listActiveTeamSessions.mockResolvedValue([]);
  mocks.resolveTeamVisibility.mockResolvedValue({ visibleIds: [] });
}

async function capture(res: Response): Promise<Outcome> {
  return {
    audit: [...mocks.auditCalls],
    body:
      res.status === 200 && res.headers.get('content-type') === 'text/event-stream'
        ? ''
        : await res.text(),
    contentType: res.headers.get('content-type'),
    s3: [...mocks.s3Keys],
    status: res.status,
  };
}

// ── team member transcript route ────────────────────────────────────────────

type TeamState = {
  auditOk: boolean;
  hasKey: boolean;
  justification: string | null;
  member: 'none' | 'optout' | 'optin';
  membership: MembershipT;
  orgRole: OrgRoleT | 'deactivated';
  teamExists: boolean;
};

function* teamStates(): Generator<TeamState> {
  for (const orgRole of [...ORG_ROLES, 'deactivated' as const]) {
    for (const teamExists of [true, false]) {
      for (const membership of MEMBERSHIPS) {
        for (const member of ['none', 'optout', 'optin'] as const) {
          for (const hasKey of [true, false]) {
            for (const auditOk of [true, false]) {
              // The route never reads a justification; prove it is ignored.
              for (const justification of [null, 'a perfectly valid justification']) {
                yield { auditOk, hasKey, justification, member, membership, orgRole, teamExists };
              }
            }
          }
        }
      }
    }
  }
}

function arrangeTeam(s: TeamState) {
  resetMocks();
  mocks.auditOk = s.auditOk;
  mocks.currentUser.mockResolvedValue(
    s.orgRole === 'deactivated' ? null : { id: ACTOR, orgRole: s.orgRole },
  );
  mocks.db.team.findUnique.mockResolvedValue(
    s.teamExists ? { githubSlug: SLUG, id: TEAM_ID, name: 'Eng' } : null,
  );
  mocks.db.teamMember.findUnique.mockResolvedValue(membershipRow(s.membership));
  mocks.getMemberForTeam.mockResolvedValue(
    s.member === 'none' ? null : { canViewTranscripts: s.member === 'optin', userId: OWNER },
  );
  mocks.db.session.findFirst.mockResolvedValue(s.hasKey ? { transcriptS3Key: 'k/1.ndjson' } : null);
}

async function runTeam(get: typeof teamTranscriptGet, s: TeamState): Promise<Outcome> {
  arrangeTeam(s);
  const url = `http://x/api/team/${SLUG}/member/bob/transcripts/00000000-0000-4000-8000-000000000001`;
  const res = await get({ nextUrl: new URL(url), url } as unknown as NextRequest, {
    params: Promise.resolve({
      id: '00000000-0000-4000-8000-000000000001',
      login: 'bob',
      slug: SLUG,
    }),
  });
  return capture(res);
}

/** The written decision table for the team member transcript route. */
function expectedTeamStatus(s: TeamState): number {
  if (s.orgRole === 'deactivated') {
    return 401; // currentUser() returns null for a deactivated account
  }
  if (!s.teamExists) {
    return 404;
  }
  // NO ORG_ADMIN bypass: only an active LEAD/MAINTAINER of THIS team reads.
  if (s.membership !== 'LEAD' && s.membership !== 'MAINTAINER') {
    return 403;
  }
  if (s.member === 'none' || s.member === 'optout') {
    return 404; // owner has not opted in to team transcripts (or is not an active member)
  }
  if (!s.hasKey) {
    return 404;
  }
  return s.auditOk ? 200 : 503; // fail-closed audit
}

async function sharedTeamDecision(s: TeamState): Promise<boolean> {
  const team = await resolveTeamAccess(
    mocks.db as never,
    { orgRole: s.orgRole as never, userId: ACTOR },
    SLUG,
    'lead_strict',
  );
  const member = s.member === 'none' ? null : { canViewTranscripts: s.member === 'optin' };
  return decideMemberTranscriptAccess(team, member).ok;
}

describe('GET /api/team/[slug]/member/[login]/transcripts/[id]', () => {
  it('current === legacy === decision table, and agrees with the shared decision', async () => {
    let n = 0;
    for (const s of teamStates()) {
      const legacy = await runTeam(legacyTeamGet, s);
      const sharedAllows = await (async () => {
        arrangeTeam(s);
        return sharedTeamDecision(s);
      })();
      const current = await runTeam(teamTranscriptGet, s);
      const label = JSON.stringify(s);
      expect(current, label).toEqual(legacy);
      expect(legacy.status, label).toBe(expectedTeamStatus(s));
      // Shared decision: allow <=> the legacy route got past the access gate
      // (anything after the gate is the session-key / audit / S3 stage).
      const passedGate =
        legacy.status === 200 ||
        legacy.status === 503 ||
        (legacy.status === 404 &&
          s.member === 'optin' &&
          !s.hasKey &&
          s.membership !== 'none' &&
          (s.membership === 'LEAD' || s.membership === 'MAINTAINER') &&
          s.teamExists &&
          s.orgRole !== 'deactivated');
      if (s.orgRole !== 'deactivated') {
        expect(sharedAllows, label).toBe(passedGate);
      }
      // Fail-closed and no leak: content and audit only on the allowed path.
      if (legacy.status === 200) {
        expect(legacy.audit).toEqual([
          {
            action: 'VIEW_TRANSCRIPT',
            actorUserId: ACTOR,
            targetSessionId: '00000000-0000-4000-8000-000000000001',
            targetUserId: OWNER,
          },
        ]);
        expect(legacy.contentType).toBe('application/x-ndjson');
        expect(legacy.s3).toEqual(['k/1.ndjson']);
      } else {
        expect(legacy.s3, label).toEqual([]);
      }
      n++;
    }
    expect(n).toBe(5 * 2 * 6 * 3 * 2 * 2 * 2);
  });

  it('never consults access grants (grants are irrelevant to this route)', async () => {
    const s: TeamState = {
      auditOk: true,
      hasKey: true,
      justification: null,
      member: 'optin',
      membership: 'LEAD',
      orgRole: 'MEMBER',
      teamExists: true,
    };
    await runTeam(teamTranscriptGet, s);
    expect(mocks.db.accessGrant.findMany).not.toHaveBeenCalled();
  });

  it('an ORG_ADMIN who is not a lead of the team is refused 403 (no admin bypass)', async () => {
    const out = await runTeam(teamTranscriptGet, {
      auditOk: true,
      hasKey: true,
      justification: null,
      member: 'optin',
      membership: 'MEMBER',
      orgRole: 'ORG_ADMIN',
      teamExists: true,
    });
    expect(out.status).toBe(403);
    expect(out.audit).toEqual([]);
  });
});

// ── org transcript route ────────────────────────────────────────────────────

type OrgState = {
  auditOk: boolean;
  grant: boolean;
  hasKey: boolean;
  justification: string | null;
  orgRole: OrgRoleT | 'deactivated';
  sessionExists: boolean;
  shares: boolean;
};

const JUSTIFICATIONS: (string | null)[] = [
  null,
  '',
  'too short',
  '  padded valid justification  ',
  'x'.repeat(1001),
  'x'.repeat(1000),
];

function* orgStates(): Generator<OrgState> {
  for (const orgRole of [...ORG_ROLES, 'deactivated' as const]) {
    for (const sessionExists of [true, false]) {
      for (const grant of [false, true]) {
        for (const shares of [false, true]) {
          for (const justification of JUSTIFICATIONS) {
            for (const hasKey of [true, false]) {
              for (const auditOk of [true, false]) {
                yield { auditOk, grant, hasKey, justification, orgRole, sessionExists, shares };
              }
            }
          }
        }
      }
    }
  }
}

function arrangeOrg(s: OrgState) {
  resetMocks();
  mocks.auditOk = s.auditOk;
  mocks.currentUser.mockResolvedValue(
    s.orgRole === 'deactivated' ? null : { id: ACTOR, orgRole: s.orgRole },
  );
  mocks.getSessionOrgContext.mockResolvedValue(
    s.sessionExists
      ? {
          ownerUserId: OWNER,
          shareTranscriptsWithOrg: s.shares,
          transcriptS3Key: s.hasKey ? 'k/2.ndjson' : null,
        }
      : null,
  );
  // hasActiveGrant filters active/approved/unrevoked/unexpired in the query; an
  // inactive grant is therefore an empty result, exactly like no grant.
  mocks.db.accessGrant.findMany.mockResolvedValue(
    s.grant
      ? [
          {
            scope: 'SINGLE_SESSION',
            targetSessionId: '00000000-0000-4000-8000-000000000002',
            targetUserId: null,
          },
        ]
      : [],
  );
}

async function runOrg(get: typeof orgGet, s: OrgState): Promise<Outcome> {
  arrangeOrg(s);
  const url = new URL('http://x/api/org/transcripts/00000000-0000-4000-8000-000000000002');
  if (s.justification !== null) {
    url.searchParams.set('justification', s.justification);
  }
  const res = await get({ nextUrl: url, url: url.href } as unknown as NextRequest, {
    params: Promise.resolve({ id: '00000000-0000-4000-8000-000000000002' }),
  });
  return capture(res);
}

/** The written decision table for the org transcript route. */
function expectedOrgStatus(s: OrgState): number {
  if (s.orgRole === 'deactivated') {
    return 401;
  }
  if (!s.sessionExists) {
    return 404;
  }
  const admin = s.orgRole === 'ORG_ADMIN';
  // ORG_ADMIN: standing access (grant irrelevant). Everyone else, including a plain
  // MEMBER, VIEWER_AGGREGATE and INVESTIGATOR: only through an active covering grant.
  if (!admin && !s.grant) {
    return 403;
  }
  const validJustification =
    s.justification !== null &&
    s.justification.trim().length >= 10 &&
    s.justification.trim().length <= 1000;
  if (admin && !s.shares && !validJustification) {
    return 404;
  }
  if (!s.hasKey) {
    return 404;
  }
  return s.auditOk ? 200 : 503;
}

describe('GET /api/org/transcripts/[id]', () => {
  it('current === legacy === decision table, and agrees with the shared decisions', async () => {
    let n = 0;
    for (const s of orgStates()) {
      const legacy = await runOrg(legacyOrgGet, s);
      const current = await runOrg(orgGet, s);
      const label = JSON.stringify(s);
      expect(current, label).toEqual(legacy);
      expect(legacy.status, label).toBe(expectedOrgStatus(s));

      if (s.orgRole !== 'deactivated' && s.sessionExists) {
        arrangeOrg(s);
        const session = await decideOrgSessionAccess(
          mocks.db as never,
          { orgRole: s.orgRole as never, userId: ACTOR },
          { ownerUserId: OWNER, sessionId: '00000000-0000-4000-8000-000000000002' },
        );
        // 403 <=> the shared session decision refuses.
        expect(legacy.status === 403, label).toBe(!session.ok);
        if (session.ok) {
          const content = decideOrgTranscriptContent(session.value, {
            actorUserId: ACTOR,
            ownerSharesTranscriptsWithOrg: s.shares,
            ownerUserId: OWNER,
            rawJustification: s.justification,
            sessionId: '00000000-0000-4000-8000-000000000002',
          });
          const gated = !content.ok;
          // 404 from the content rule alone (key present) <=> justification_required.
          if (s.hasKey) {
            expect(legacy.status === 404, label).toBe(gated);
          }
          if (legacy.status === 200 && content.ok) {
            expect(legacy.audit, label).toEqual(
              content.audit.map((a) => JSON.parse(JSON.stringify(a))),
            );
          }
        }
      }
      if (legacy.status !== 200) {
        expect(legacy.s3, label).toEqual([]);
      }
      n++;
    }
    expect(n).toBe(5 * 2 * 2 * 2 * 6 * 2 * 2);
  });

  it('records the justification only when an admin relied on it', async () => {
    const base: OrgState = {
      auditOk: true,
      grant: false,
      hasKey: true,
      justification: '  incident review 1234  ',
      orgRole: 'ORG_ADMIN',
      sessionExists: true,
      shares: false,
    };
    const relied = await runOrg(orgGet, base);
    expect(relied.status).toBe(200);
    expect(relied.audit).toEqual([
      {
        action: 'VIEW_TRANSCRIPT',
        actorUserId: ACTOR,
        justification: 'incident review 1234',
        targetSessionId: '00000000-0000-4000-8000-000000000002',
        targetUserId: OWNER,
      },
    ]);
    const shared = await runOrg(orgGet, { ...base, shares: true });
    expect((shared.audit[0] as { justification: unknown }).justification).toBeNull();
    const viaGrant = await runOrg(orgGet, { ...base, grant: true, orgRole: 'INVESTIGATOR' });
    expect(viaGrant.status).toBe(200);
    expect((viaGrant.audit[0] as { justification: unknown }).justification).toBeNull();
  });
});

// ── team sessions stream route (metadata only, but the same lead gate) ──────

type StreamState = {
  membership: MembershipT;
  orgRole: OrgRoleT | 'deactivated';
  teamExists: boolean;
};

function* streamStates(): Generator<StreamState> {
  for (const orgRole of [...ORG_ROLES, 'deactivated' as const]) {
    for (const teamExists of [true, false]) {
      for (const membership of MEMBERSHIPS) {
        yield { membership, orgRole, teamExists };
      }
    }
  }
}

async function runStream(get: typeof teamStreamGet, s: StreamState): Promise<Outcome> {
  resetMocks();
  mocks.currentUser.mockResolvedValue(
    s.orgRole === 'deactivated' ? null : { id: ACTOR, orgRole: s.orgRole },
  );
  mocks.db.team.findUnique.mockResolvedValue(
    s.teamExists ? { githubSlug: SLUG, id: TEAM_ID, name: 'Eng' } : null,
  );
  mocks.db.teamMember.findUnique.mockResolvedValue(membershipRow(s.membership));
  const ac = new AbortController();
  const res = await get(
    { nextUrl: new URL('http://x/'), signal: ac.signal } as unknown as NextRequest,
    { params: Promise.resolve({ slug: SLUG }) },
  );
  const out = await capture(res);
  if (res.status === 200 && res.body) {
    const reader = res.body.getReader();
    await reader.read(); // first snapshot
    ac.abort(); // clears the poll timer
  }
  return out;
}

function expectedStreamStatus(s: StreamState): number {
  if (s.orgRole === 'deactivated') {
    return 401;
  }
  if (!s.teamExists) {
    return 404;
  }
  const lead = s.membership === 'LEAD' || s.membership === 'MAINTAINER';
  return lead || s.orgRole === 'ORG_ADMIN' ? 200 : 403; // ORG_ADMIN bypass applies HERE
}

describe('GET /api/team/[slug]/sessions/stream', () => {
  it('current === legacy === decision table, and agrees with the shared lead decision', async () => {
    let n = 0;
    for (const s of streamStates()) {
      const legacy = await runStream(legacyStreamGet, s);
      const current = await runStream(teamStreamGet, s);
      const label = JSON.stringify(s);
      expect(current, label).toEqual(legacy);
      expect(legacy.status, label).toBe(expectedStreamStatus(s));
      if (s.orgRole !== 'deactivated') {
        resetMocks();
        mocks.db.team.findUnique.mockResolvedValue(
          s.teamExists ? { githubSlug: SLUG, id: TEAM_ID, name: 'Eng' } : null,
        );
        mocks.db.teamMember.findUnique.mockResolvedValue(membershipRow(s.membership));
        const d = await resolveTeamAccess(
          mocks.db as never,
          { orgRole: s.orgRole as never, userId: ACTOR },
          SLUG,
          'lead',
        );
        expect(d.ok, label).toBe(legacy.status === 200);
      }
      n++;
    }
    expect(n).toBe(5 * 2 * 6);
  });
});

// ── me transcript route (no shared rule: owner-only is a query predicate) ───

describe('GET /api/me/transcripts/[id] (left as is: pinned)', () => {
  it('scopes the lookup to the caller regardless of org role; no audit; 404 without a key', async () => {
    const { GET } = await import('../src/app/api/me/transcripts/[id]/route');
    for (const orgRole of ORG_ROLES) {
      for (const hasKey of [true, false]) {
        resetMocks();
        mocks.currentUser.mockResolvedValue({ id: ACTOR, orgRole });
        mocks.db.session.findFirst.mockResolvedValue(
          hasKey ? { transcriptS3Key: 'k/3.ndjson' } : null,
        );
        const res = await GET({} as NextRequest, {
          params: Promise.resolve({ id: '00000000-0000-4000-8000-000000000003' }),
        });
        expect(res.status).toBe(hasKey ? 200 : 404);
        expect(mocks.db.session.findFirst).toHaveBeenCalledWith({
          select: { transcriptS3Key: true },
          where: { sessionId: '00000000-0000-4000-8000-000000000003', userId: ACTOR },
        });
        expect(mocks.auditCalls).toEqual([]);
      }
    }
    resetMocks();
    mocks.currentUser.mockResolvedValue(null);
    const res = await GET({} as NextRequest, {
      params: Promise.resolve({ id: '00000000-0000-4000-8000-000000000003' }),
    });
    expect(res.status).toBe(401);
  });
});

beforeEach(() => {
  resetMocks();
});
