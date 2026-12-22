import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), share: vi.fn() }));
vi.mock('@ai-agents-observability/actions', () => ({
  lookupShareRecipient: mocks.lookup,
  shareSession: mocks.share,
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth', () => ({
  currentUser: async () => ({ id: 'u1' }),
  redirectToLogin: vi.fn(),
}));
vi.mock('@/lib/web-action-ctx', () => ({ webActionCtx: async () => ({}) }));

import { shareSession } from '../src/app/me/sessions/[id]/actions';
import { shareConfirmMessage } from '../src/components/me/share-confirm';

const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    f.set(k, v);
  }
  return f;
};

describe('sharing a session', () => {
  beforeEach(() => vi.clearAllMocks());

  it('says whose address it is, leading with what the person cannot choose', () => {
    const f = form({ days: '1', email: 'carol@corp.com' });
    expect(shareConfirmMessage(f, { displayName: 'Carol', githubLogin: 'mallory' })).toBe(
      'carol@corp.com belongs to GitHub user @mallory (display name "Carol").\n\nGive them access to this session, including its transcript, for 1 day?',
    );
    expect(shareConfirmMessage(f, { displayName: null, githubLogin: null })).toContain(
      'an account with no GitHub login.',
    );
  });

  it('refuses a share that skipped the recipient check', async () => {
    expect(await shareSession(form({ email: 'a@b.co', sessionId: 's' }))).toHaveProperty('error');
    expect(mocks.share).not.toHaveBeenCalled();
  });

  it('binds the share to the recipient that was shown', async () => {
    mocks.share.mockResolvedValue({ ok: true, value: { email: 'a@b.co', recipientLogin: 'al' } });
    await shareSession(form({ email: 'a@b.co', recipientId: 'r1', sessionId: 's' }));
    expect(mocks.share.mock.calls[0]?.[1]).toMatchObject({ days: 7, recipientId: 'r1' });
  });
});
