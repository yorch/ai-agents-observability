import { approveConfirmation } from '@ai-agents-observability/oauth';

import { tools as grantTools } from '../../src/tools/grants';
import { tools as meWriteTools } from '../../src/tools/me/write';
import type { FakeDb } from '../oauth/fake-db';
import { type McpHarness, makeMcpHarness, USER_A, USER_B } from '../server/harness';

type Row = Record<string, unknown>;

export const SESSION_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const SESSION_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const REPO_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const EXTRA_TABLES = [
  'session',
  'sessionFeedback',
  'score',
  'repo',
  'sessionPRLink',
  'visibilityPolicy',
  'accessGrant',
  'authToken',
  'deletionRequest',
];

/**
 * Teach the shared in-memory FakeDb the extra models the me/grants actions touch.
 * Only what these tests need: array `orderBy`, `take`, and the two compound upserts.
 */
export function extendDb(db: FakeDb): void {
  const raw = db as unknown as {
    delegate(name: string): Record<string, (...a: never[]) => unknown>;
    tables: Record<string, Row[]>;
  };
  for (const name of EXTRA_TABLES) {
    raw.tables[name] = [];
    Object.defineProperty(db, name, {
      configurable: true,
      get: () => {
        const d = raw.delegate(name) as Record<string, (a: Row) => Promise<unknown>>;
        return {
          ...d,
          create: async (a: Row) => {
            const data = { ...(a.data as Row) };
            if (name === 'accessGrant') {
              data.requestedAt ??= new Date();
              data.grantedAt ??= null;
              data.expiresAt ??= null;
              data.revokedAt ??= null;
              data.grantedByUserId ??= null;
            }
            if (name === 'deletionRequest') {
              data.processedAt ??= null;
            }
            return (d.create as (x: Row) => Promise<unknown>)({ ...a, data });
          },
          findMany: async (a: Row) => {
            const { orderBy, take, ...rest } = a;
            let list = (await (d.findMany as (x: Row) => Promise<Row[]>)(rest)) as Row[];
            if (Array.isArray(orderBy)) {
              list = [...list].sort((x, y) => {
                const dx = (x.requestedAt as Date).getTime() - (y.requestedAt as Date).getTime();
                return dx !== 0 ? -dx : String(y.id).localeCompare(String(x.id));
              });
            }
            return typeof take === 'number' ? list.slice(0, take) : list;
          },
          upsert: async (a: Row) => {
            const where = a.where as Row;
            const flat = where.sessionId_userId ? (where.sessionId_userId as Row) : where;
            return (d.upsert as (x: Row) => Promise<unknown>)({ ...a, where: flat });
          },
        };
      },
    });
  }
  const orig = db.$queryRaw as unknown as (...a: unknown[]) => Promise<Row[]>;
  (db as unknown as { $queryRaw: unknown }).$queryRaw = async (...a: unknown[]) =>
    (await orig(...a)).map((r) => ({ ...r, deactivatedAt: r.deactivated_at, orgRole: r.org_role }));
  (db as unknown as { $executeRaw: unknown }).$executeRaw = async () => 1;
}

export type Preview = {
  status: 'preview';
  confirm_token: string;
  approval_required: boolean;
  approval_url?: string;
  tier: 1 | 2;
  will_change: string;
  diff: { field: string; before: unknown; after: unknown }[];
};

export async function ready(
  opts: { scopes?: string; role?: string; userId?: string; withUserB?: boolean } = {},
) {
  const h = await makeMcpHarness();
  extendDb(h.db);
  for (const t of [...meWriteTools, ...grantTools]) {
    h.registry.register(t);
  }
  const userId = opts.userId ?? USER_A;
  h.db.rows('user').find((r) => r.id === userId) ??
    h.db.rows('user').push({ deactivatedAt: null, id: userId, orgRole: 'MEMBER' });
  if (opts.role) {
    h.db.one('user', (r) => r.id === userId).orgRole = opts.role;
  }
  const minted = await h.mint({
    scopes: opts.scopes ?? 'me:read me:write me:privacy me:destructive grants:request',
    userId,
  });
  const { sessionId } = await h.init(minted.token);
  return { h, minted, sessionId, token: minted.token, userId };
}

export type Ready = Awaited<ReturnType<typeof ready>>;

export function seedSession(h: McpHarness, sessionId: string, userId: string, repoId?: string) {
  h.db.rows('session').push({
    agentType: 'CLAUDE_CODE',
    gitBranch: 'main',
    repo: null,
    repoId: repoId ?? null,
    sessionId,
    startedAt: new Date('2025-12-30T09:15:00Z'),
    userId,
    userMessageCount: 3,
  });
}

export const callTool = (r: Ready, tool: string, args: Record<string, unknown>) =>
  r.h.call(r.token, r.sessionId, tool, args);

export async function preview(r: Ready, tool: string, args: Record<string, unknown>) {
  const res = await callTool(r, tool, { ...args, confirm: false });
  if (res.isError) {
    throw new Error(`preview failed: ${res.text}`);
  }
  return res.structured as unknown as Preview;
}

export const apply = (r: Ready, tool: string, args: Record<string, unknown>, token?: string) =>
  callTool(r, tool, { ...args, confirm: true, ...(token ? { confirm_token: token } : {}) });

/** What the web approval page does: sets `approved_at` on the user's pending confirmation. */
export async function approve(r: Ready, tool: string) {
  const row = [...r.h.db.rows('oAuthConfirmation')]
    .reverse()
    .find((c) => c.tool === tool && c.approvedAt === null);
  if (!row) {
    throw new Error('no pending confirmation');
  }
  await approveConfirmation(r.h.db.asDb(), {
    approvalNonce: row.approvalNonce as string,
    id: row.id as string,
    now: r.h.clock.now,
    userId: r.userId,
  });
}

export const code = (res: { errorBody?: { error: { code: string } } }) => res.errorBody?.error.code;

export { USER_A, USER_B };
