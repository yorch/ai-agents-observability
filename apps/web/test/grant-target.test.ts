import { parseLogin, parseSessionRef } from '@ai-agents-observability/actions';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveGrantTarget } from '../src/lib/grant-target';

const ID = '0190a1b2-0000-7000-8000-00000000000a';
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const dbWith = (user: { id: string } | null) => ({
  user: {
    findFirst: vi.fn(async () => user),
    findMany: vi.fn(async () => (user ? [{ email: 'ann@example.com', ...user }] : [])),
  },
});
const byUser = (db: ReturnType<typeof dbWith>, user: string) =>
  resolveGrantTarget(db as never, { scope: 'USER_SESSIONS', session: '', user });

beforeEach(() => vi.stubEnv('JWT_ED25519_PRIVATE_KEY', 'test-only-key'));
afterEach(() => vi.unstubAllEnvs());

describe('parseSessionRef', () => {
  it.each([
    ID,
    ` ${ID.toUpperCase()} `,
    `https://obs.example.com/org/sessions/${ID}`,
    `https://obs.example.com/team/core/members/u/sessions/${ID}/transcript?page=2`,
  ])('reads %s', (raw) => expect(parseSessionRef(raw)).toBe(ID));

  it.each(['', 'nope', `https://obs.example.com/users/${ID}`, `/sessions/${ID}ff`])(
    'refuses %s',
    (raw) => expect(parseSessionRef(raw)).toBeNull(),
  );
});

describe('parseLogin', () => {
  it.each(['Octo-Cat', '@octo-cat', 'https://github.com/octo-cat/'])('reads %s', (raw) =>
    expect(parseLogin(raw)).toBe('octo-cat'),
  );
  it.each(['', 'a b', 'ann@example.com', '%'])('refuses %s', (raw) =>
    expect(parseLogin(raw)).toBeNull(),
  );
});

describe('resolveGrantTarget', () => {
  it('uses the account that has the login', async () => {
    expect(await byUser(dbWith({ id: ID }), '@Octocat')).toEqual({
      login: 'octocat',
      ok: true,
      targetSessionId: null,
      targetUserId: ID,
    });
  });

  it('answers an unknown login in the same shape, with a stable id', async () => {
    const first = await byUser(dbWith(null), 'nobody');
    const again = await byUser(dbWith(null), '@Nobody');
    const known = await byUser(dbWith({ id: ID }), 'nobody');
    expect(first).toEqual(again);
    expect(Object.keys(first)).toEqual(Object.keys(known));
    expect(first).toMatchObject({
      login: 'nobody',
      ok: true,
      targetUserId: expect.stringMatching(UUID_V4),
    });
    expect(await byUser(dbWith(null), 'someone')).not.toMatchObject({
      targetUserId: (first as { targetUserId: string }).targetUserId,
    });
  });

  it('keys the placeholder, so a requester cannot compute it', async () => {
    const first = await byUser(dbWith(null), 'nobody');
    vi.stubEnv('JWT_ED25519_PRIVATE_KEY', 'another-key');
    expect(await byUser(dbWith(null), 'nobody')).not.toEqual(first);
  });

  it('takes an email for people without a GitHub login, as silent about who exists', async () => {
    const known = await byUser(dbWith({ id: ID }), ' Ann@Example.com ');
    expect(known).toMatchObject({ login: 'ann@example.com', ok: true, targetUserId: ID });
    const unknown = await byUser(dbWith(null), 'ann@example.com');
    expect(Object.keys(unknown)).toEqual(Object.keys(known));
    expect(unknown).toMatchObject({ ok: true, targetUserId: expect.stringMatching(UUID_V4) });
    expect(unknown).toEqual(await byUser(dbWith(null), 'ANN@example.com'));
  });

  it('refuses only on format, before any lookup', async () => {
    const db = dbWith({ id: ID });
    expect(await byUser(db, 'not a login')).toMatchObject({ ok: false });
    expect(
      await resolveGrantTarget(db as never, { scope: 'SINGLE_SESSION', session: 'x', user: '' }),
    ).toMatchObject({ ok: false });
    expect(db.user.findFirst).not.toHaveBeenCalled();
  });
});
