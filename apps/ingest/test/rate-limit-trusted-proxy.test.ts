import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { clientIp } from '../src/lib/request-ip';
import type { AppEnv } from '../src/types';

/**
 * The counting rule itself is tested in packages/access. This pins that ingest uses it:
 * it once had its own copy, off by one, which read the entry the client chose.
 */
async function resolve(
  count: number | undefined,
  forwardedFor?: string,
  peer?: string,
): Promise<string | null> {
  const app = new Hono<AppEnv>();
  app.get('/', (c) => c.json(clientIp(c, count)));
  const res = await app.request(
    '/',
    forwardedFor ? { headers: { 'x-forwarded-for': forwardedFor } } : {},
    peer ? { requestIP: () => ({ address: peer }) } : undefined,
  );
  return (await res.json()) as string | null;
}

describe('clientIp', () => {
  it('takes the Nth entry from the right', async () => {
    expect(await resolve(1, '1.2.3.4', '10.0.0.1')).toBe('1.2.3.4');
    expect(await resolve(2, '1.2.3.4, 10.0.0.1', '10.0.0.2')).toBe('1.2.3.4');
  });

  it('ignores the entries a client put in front', async () => {
    expect(await resolve(1, '6.6.6.6, 1.2.3.4', '10.0.0.1')).toBe('1.2.3.4');
  });

  it('ignores the header when no proxy is configured', async () => {
    expect(await resolve(undefined, '6.6.6.6', '10.0.0.1')).toBe('10.0.0.1');
    expect(await resolve(0, '6.6.6.6', '10.0.0.1')).toBe('10.0.0.1');
  });

  it('falls back to the socket peer when the header is absent or too short', async () => {
    expect(await resolve(1, undefined, '192.168.1.1')).toBe('192.168.1.1');
    expect(await resolve(2, '1.2.3.4', '192.168.1.1')).toBe('192.168.1.1');
  });

  it('is null when there is nothing to trust', async () => {
    expect(await resolve(1)).toBeNull();
  });
});
