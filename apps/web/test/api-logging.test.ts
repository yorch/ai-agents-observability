import { notFound, redirect } from 'next/navigation';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

import { withRouteLogging } from '../src/lib/api-logging';

describe('withRouteLogging', () => {
  it('lets redirect() and notFound() through to Next instead of answering 500', async () => {
    const redirecting = withRouteLogging('t', async () => redirect('/login'));
    const missing = withRouteLogging('t', async () => notFound());
    await expect(redirecting()).rejects.toThrow('NEXT_REDIRECT');
    await expect(missing()).rejects.toThrow('NEXT_HTTP_ERROR_FALLBACK;404');
  });

  it('turns any other error into a 500 without its message', async () => {
    const res = await withRouteLogging('t', async () => {
      throw new Error('secret detail');
    })();
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('secret detail');
  });

  it('marks responses private unless the route says otherwise', async () => {
    const plain = await withRouteLogging('t', async () => new Response('x'))();
    expect(plain.headers.get('cache-control')).toBe('private, no-store');
    const own = await withRouteLogging(
      't',
      async () => new Response('x', { headers: { 'cache-control': 'no-cache' } }),
    )();
    expect(own.headers.get('cache-control')).toBe('no-cache');
  });
});
