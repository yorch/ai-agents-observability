import { resetTranscriptSearchCaps } from '../../src/tools/org/sessions';
import { ToolRegistry } from '../../src/tools/registry';
import { resetActivePollLimits } from '../../src/tools/team/individual';
import { type McpHarness, makeMcpHarness } from '../server/harness';

export const IDS = {
  adminUser: '00000000-0000-4000-8000-0000000000a1',
  investigator: '00000000-0000-4000-8000-0000000000a4',
  lead: '00000000-0000-4000-8000-0000000000b1',
  maintainer: '00000000-0000-4000-8000-0000000000b2',
  member: '00000000-0000-4000-8000-0000000000c1',
  otherLead: '00000000-0000-4000-8000-0000000000b3',
  owner: '00000000-0000-4000-8000-0000000000d1',
  sessionA: '11111111-aaaa-4aaa-8aaa-000000000001',
  sessionB: '11111111-aaaa-4aaa-8aaa-000000000002',
  sessionC: '11111111-aaaa-4aaa-8aaa-000000000003',
  teamCore: '22222222-aaaa-4aaa-8aaa-000000000001',
  teamOther: '22222222-aaaa-4aaa-8aaa-000000000002',
  viewer: '00000000-0000-4000-8000-0000000000a3',
} as const;

type Row = Record<string, unknown>;

export type World = {
  grants: Row[];
  members: Row[];
  repos: Row[];
  sessions: Row[];
  teams: Row[];
};

export function defaultWorld(): World {
  return {
    grants: [],
    members: [
      { leftAt: null, roleInTeam: 'LEAD', teamId: IDS.teamCore, userId: IDS.lead },
      { leftAt: null, roleInTeam: 'MAINTAINER', teamId: IDS.teamCore, userId: IDS.maintainer },
      { leftAt: null, roleInTeam: 'MEMBER', teamId: IDS.teamCore, userId: IDS.member },
      { leftAt: null, roleInTeam: 'MEMBER', teamId: IDS.teamCore, userId: IDS.owner },
      { leftAt: null, roleInTeam: 'LEAD', teamId: IDS.teamOther, userId: IDS.otherLead },
    ],
    repos: [{ githubName: 'api', githubOwner: 'acme', id: 'repo-1' }],
    sessions: [],
    teams: [
      { githubSlug: 'core', id: IDS.teamCore, name: 'Core' },
      { githubSlug: 'other', id: IDS.teamOther, name: 'Other' },
    ],
  };
}

const ROLE_OF: Record<string, string> = {
  [IDS.adminUser]: 'ORG_ADMIN',
  [IDS.investigator]: 'INVESTIGATOR',
  [IDS.lead]: 'MEMBER',
  [IDS.maintainer]: 'MEMBER',
  [IDS.member]: 'MEMBER',
  [IDS.otherLead]: 'MEMBER',
  [IDS.owner]: 'MEMBER',
  [IDS.viewer]: 'VIEWER_AGGREGATE',
};

/** Table delegates for the models the access layer and the handlers read through `ctx.db`. */
export function installWorld(h: McpHarness, world: World): void {
  const def = (name: string, value: unknown) =>
    Object.defineProperty(h.db, name, { configurable: true, value });
  def('team', {
    findMany: async () => world.teams,
    findUnique: async ({ where }: { where: { githubSlug: string } }) =>
      world.teams.find((t) => t.githubSlug === where.githubSlug) ?? null,
  });
  def('teamMember', {
    findMany: async ({ where }: { where: { userId: string } }) =>
      world.members
        .filter((m) => m.userId === where.userId && m.leftAt === null)
        .map((m) => ({
          ...m,
          team: world.teams.find((t) => t.id === m.teamId),
        })),
    findUnique: async ({
      where,
    }: {
      where: { teamId_userId: { teamId: string; userId: string } };
    }) =>
      world.members.find(
        (m) => m.teamId === where.teamId_userId.teamId && m.userId === where.teamId_userId.userId,
      ) ?? null,
  });
  def('accessGrant', {
    findMany: async ({ where }: { where: { granteeUserId: string } }) =>
      world.grants.filter(
        (g) =>
          g.granteeUserId === where.granteeUserId &&
          g.grantedAt !== null &&
          g.revokedAt === null &&
          (g.expiresAt as Date).getTime() > Date.now(),
      ),
  });
  def('repo', {
    findFirst: async () => world.repos[0] ?? null,
  });
  def('session', {
    aggregate: async () => ({
      _count: { sessionId: 3 },
      _sum: { toolCallCount: 10, totalCostUsd: 1.5 },
    }),
    findFirst: async ({ where }: { where: { sessionId: string; userId?: string } }) =>
      world.sessions.find(
        (s) => s.sessionId === where.sessionId && (!where.userId || s.userId === where.userId),
      ) ?? null,
    findMany: async ({ where }: { where: Row }) => {
      const ids = (where.sessionId as { in?: string[] } | undefined)?.in;
      const users = (where.userId as { in?: string[] } | undefined)?.in;
      return world.sessions
        .filter(
          (s) =>
            (!ids || ids.includes(s.sessionId as string)) &&
            (!users || users.includes(s.userId as string)),
        )
        .map((s) => ({ ...s, repo: s.repo ?? null, user: s.user ?? null }));
    },
  });
}

export function sessionRow(over: Row = {}): Row {
  return {
    agentType: 'CLAUDE_CODE',
    endedAt: null,
    frictionScore: 0.2,
    gitBranch: 'main',
    repo: { githubName: 'api', githubOwner: 'acme' },
    sessionId: IDS.sessionA,
    shapeLabel: 'debugging',
    startedAt: new Date('2025-12-31T10:00:00Z'),
    status: 'ACTIVE',
    toolCallCount: 4,
    totalCostUsd: '1.25',
    totalInputTokens: 100n,
    totalOutputTokens: 50n,
    transcriptS3Key: 'k/a.ndjson.zst',
    user: { displayName: 'Ada', githubLogin: 'ada', id: IDS.owner },
    userId: IDS.owner,
    userMessageCount: 2,
    ...over,
  };
}

export async function toolHarness(
  tools: readonly import('../../src/tools/registry').RegisteredTool[],
  config: Parameters<typeof makeMcpHarness>[0] extends infer O
    ? O extends { config?: infer C }
      ? C
      : never
    : never = {},
) {
  const registry = new ToolRegistry();
  for (const t of tools) {
    registry.register(t);
  }
  const h = await makeMcpHarness({ config, registry });
  resetActivePollLimits();
  resetTranscriptSearchCaps();
  for (const [id, role] of Object.entries(ROLE_OF)) {
    h.addUser(id, role);
  }
  return h;
}

export async function session(h: McpHarness, userId: string, scopes: string) {
  const minted = await h.mint({ scopes, userId });
  const { sessionId } = await h.init(minted.token);
  return { minted, sessionId, token: minted.token };
}

export async function callAs(
  h: McpHarness,
  userId: string,
  scopes: string,
  tool: string,
  args: Record<string, unknown> = {},
) {
  const { sessionId, token } = await session(h, userId, scopes);
  return h.call(token, sessionId, tool, args);
}

export function code(res: { errorBody?: { error: { code: string } } }): string | undefined {
  return res.errorBody?.error.code;
}
