import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ requestAccountDeletion: vi.fn() }));

vi.mock('@ai-agents-observability/actions', () => ({
  requestAccountDeletion: mocks.requestAccountDeletion,
}));
vi.mock('@/lib/api-logging', () => ({
  withRouteLogging: (_name: string, handler: unknown) => handler,
}));
vi.mock('@/lib/auth', () => ({ currentUser: async () => ({ id: 'u1' }) }));
vi.mock('@/lib/config', () => ({ getConfig: () => ({ appBaseUrl: 'http://localhost' }) }));
vi.mock('@/lib/web-action-ctx', () => ({ webActionCtx: async () => ({}) }));

async function post(): Promise<Response> {
  const { POST } = await import('../src/app/api/me/delete/route');
  return (POST as unknown as (req: Request) => Promise<Response>)(
    new Request('http://localhost/api/me/delete', {
      body: '{}',
      headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      method: 'POST',
    }),
  );
}

describe('POST /api/me/delete', () => {
  beforeEach(() => vi.clearAllMocks());

  it('tells the last org admin what to do instead of answering 401', async () => {
    mocks.requestAccountDeletion.mockResolvedValue({
      code: 'last_admin',
      message: 'Promote another admin first.',
      ok: false,
    });
    const res = await post();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Promote another admin first.' });
  });

  it('says so when a request is already pending', async () => {
    mocks.requestAccountDeletion.mockResolvedValue({
      code: 'conflict',
      message: 'Already asked.',
      ok: false,
    });
    const res = await post();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Already asked.' });
  });

  it('still answers 401 when the actor is no longer active', async () => {
    mocks.requestAccountDeletion.mockResolvedValue({ code: 'forbidden', message: 'x', ok: false });
    expect((await post()).status).toBe(401);
  });

  it.each([
    ['rate_limited', 429],
    ['audit_unavailable', 503],
  ])('answers %s with %i, not 401', async (code, status) => {
    mocks.requestAccountDeletion.mockResolvedValue({ code, message: 'Later.', ok: false });
    const res = await post();
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: 'Later.' });
  });
});
