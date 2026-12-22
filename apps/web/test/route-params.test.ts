import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
}));

import { agentParam, intParam, pageParams, textParam, uuidParam } from '../src/lib/route-params';

const ID = '917ae065-bc20-4c85-8fe1-028bcb440839';

describe('route params', () => {
  it('decodes page params once', async () => {
    const params = Promise.resolve({ id: ID, login: 'a%2520b', slug: 'acme~platform' });
    expect(await pageParams(params)).toEqual({ id: ID, login: 'a%20b', slug: 'acme/platform' });
  });

  it.each([{ id: 'not-a-uuid' }, { login: '%E0%A4%A' }, { login: 'a%00b' }])(
    'answers 404 for %j',
    async (params) => {
      await expect(pageParams(Promise.resolve(params as Record<string, string>))).rejects.toThrow(
        'NOT_FOUND',
      );
    },
  );

  it('drops values the database would refuse', () => {
    expect(uuidParam('zz')).toBeUndefined();
    expect(uuidParam(ID)).toBe(ID);
    expect(agentParam('CODEX')).toBe('CODEX');
    expect(agentParam('toString')).toBeUndefined();
    expect(textParam(' a\0b ')).toBe('ab');
    expect(textParam(['x', 'y'])).toBe('x');
    expect(intParam('99999999999')).toBeNull();
    expect(intParam('12abc')).toBeNull();
    expect(intParam('12')).toBe(12);
  });
});
