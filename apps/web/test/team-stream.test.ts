import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  audit: vi.fn(),
  currentUser: vi.fn(),
  db: {
    team: { findUnique: vi.fn() },
    teamMember: { findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
  },
  list: vi.fn(),
  visibility: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({ currentUser: mocks.currentUser }));
vi.mock('@/lib/prisma', () => ({ getPrisma: () => mocks.db }));
vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));
vi.mock('@/lib/audit', () => ({
  AuditAction: { VIEW_SESSION: 'VIEW_SESSION' },
  writeAuditLog: mocks.audit,
}));
vi.mock('@/lib/team-queries', () => ({
  listActiveTeamSessions: mocks.list,
  resolveTeamVisibility: mocks.visibility,
}));

import { __clearViewingAudits, GET } from '../src/app/api/team/[slug]/sessions/stream/route';

const open = () =>
  GET(new Request('http://x/stream') as never, {
    params: Promise.resolve({ slug: 'acme~core' }),
  });

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  __clearViewingAudits();
  mocks.audit.mockResolvedValue(true);
  mocks.currentUser.mockResolvedValue({ id: 'lead', orgRole: 'MEMBER' });
  mocks.db.user.findUnique.mockResolvedValue({ deactivatedAt: null, orgRole: 'MEMBER' });
  mocks.db.team.findUnique.mockResolvedValue({ githubSlug: 'acme/core', id: 't1', name: 'Core' });
  mocks.db.teamMember.findUnique.mockResolvedValue({ leftAt: null, roleInTeam: 'LEAD' });
  mocks.visibility.mockResolvedValue({ visibleIds: ['a', 'b'] });
  mocks.list.mockResolvedValue([{ sessionId: 's' }]);
});
afterEach(() => {
  vi.useRealTimers();
});

/** Collects events until the stream closes or the timers have run. */
async function read(res: Response, ms: number) {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const events: { sessions?: unknown[] }[] = [];
  let closed = false;
  const pump = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        closed = true;
        return;
      }
      events.push(JSON.parse(new TextDecoder().decode(value).slice('data: '.length)));
    }
  })();
  await vi.advanceTimersByTimeAsync(ms);
  const wasClosed = closed;
  await reader.cancel();
  await pump;
  return { closed: wasClosed, events };
}

describe('GET /api/team/[slug]/sessions/stream', () => {
  it('finds a team whose slug has a slash', async () => {
    const res = await open();
    expect(res.status).toBe(200);
    expect(mocks.db.team.findUnique.mock.calls[0]?.[0].where).toEqual({ githubSlug: 'acme/core' });
    await res.body?.cancel();
  });

  it.each([
    ['removed as lead', () => mocks.db.teamMember.findUnique.mockResolvedValue(null)],
    [
      'deactivated',
      () => mocks.db.user.findUnique.mockResolvedValue({ deactivatedAt: new Date() }),
    ],
  ])('empties the table and closes once the viewer is %s', async (_name, change) => {
    const res = await open();
    change();
    const { closed, events } = await read(res, 16_000);
    expect(closed).toBe(true);
    expect(events.at(-1)?.sessions).toEqual([]);
  });

  it('drops a member who opts out while the stream is open', async () => {
    const res = await open();
    mocks.visibility.mockResolvedValue({ visibleIds: ['a'] });
    const { closed } = await read(res, 16_000);
    expect(closed).toBe(false);
    expect(mocks.list.mock.calls.at(-1)?.[0]).toEqual(['a']);
  });

  it('audits one viewing per hour, not one per reconnect', async () => {
    for (let i = 0; i < 3; i++) {
      await (await open()).body?.cancel();
    }
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60 * 60 * 1000);
    await (await open()).body?.cancel();
    expect(mocks.audit).toHaveBeenCalledTimes(2);
  });
});
