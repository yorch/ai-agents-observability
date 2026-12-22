import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ currentUser: vi.fn(), findMany: vi.fn(), logError: vi.fn() }));

vi.mock('next/navigation', () => ({ notFound: vi.fn(), unstable_rethrow: vi.fn() }));
vi.mock('@/lib/auth', () => ({ currentUser: mocks.currentUser }));
vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), error: mocks.logError, info: vi.fn(), warn: vi.fn() },
}));

vi.mock('@ai-agents-observability/db', async (importActual) => ({
  ...(await importActual<object>()),
  createClient: () => ({ session: { findMany: mocks.findMany } }),
  withInteractiveOnly: <T>(client: T): T => client,
}));
vi.stubEnv('DATABASE_URL', 'postgresql://test:test@x:5432/x');

import { NextRequest } from 'next/server';

import { GET } from '../src/app/api/me/export/route';

const session = (i: number, over: Record<string, unknown> = {}) => ({
  agentType: 'CODEX',
  endedAt: null,
  frictionScore: null,
  repo: { githubName: 'web', githubOwner: 'acme' },
  sessionId: `s${i}`,
  startedAt: new Date(0),
  status: 'COMPLETED',
  totalCostUsd: 1,
  ...over,
});
const get = (qs = '') => GET(new NextRequest(`http://x/api/me/export${qs}`));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.currentUser.mockResolvedValue({ id: 'u1' });
  mocks.findMany.mockReset();
});

describe('GET /api/me/export', () => {
  it('exports past the first page, reading by cursor', async () => {
    mocks.findMany
      .mockResolvedValueOnce(Array.from({ length: 1000 }, (_, i) => session(i)))
      .mockResolvedValueOnce([session(1000)]);
    const lines = (await (await get()).text()).trimEnd().split('\n');
    expect(lines).toHaveLength(1 + 1001);
    expect(mocks.findMany.mock.calls[1]?.[0]).toMatchObject({
      cursor: { sessionId: 's999' },
      skip: 1,
    });
  });

  it('names the agent in a last column, so positions of the others do not move', async () => {
    mocks.findMany.mockResolvedValueOnce([session(1)]);
    const lines = (await (await get()).text()).trimEnd().split('\n');
    expect(lines[0]).toMatch(/^cost_usd,.*,status,agent$/);
    expect(lines[1]).toMatch(/,COMPLETED,CODEX$/);
  });

  it('neutralises formulas and carriage returns in cells', async () => {
    mocks.findMany.mockResolvedValueOnce([
      session(1, { shapeLabel: '=HYPERLINK("http://evil")' }),
      session(2, { shapeLabel: 'a\rb' }),
    ]);
    const csv = await (await get()).text();
    expect(csv).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(csv).toContain('"a\rb"');
  });

  it('drops an unknown agent rather than failing', async () => {
    mocks.findMany.mockResolvedValueOnce([]);
    expect((await get('?agent=nope')).status).toBe(200);
  });

  it('breaks the download when a later batch fails, so it cannot pass for complete', async () => {
    mocks.findMany
      .mockResolvedValueOnce(Array.from({ length: 1000 }, (_, i) => session(i)))
      .mockRejectedValueOnce(new Error('db down'));
    await expect((await get()).text()).rejects.toThrow();
    expect(mocks.logError).toHaveBeenCalled();
  });
});
