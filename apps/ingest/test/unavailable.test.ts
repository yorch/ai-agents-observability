import { createClient } from '@ai-agents-observability/db';
import { describe, expect, it } from 'vitest';

import { createApp } from '../src/app';
import { isUnavailable } from '../src/lib/unavailable';
import { makeTestConfig, makeTestDeps } from './helpers';

// The hook deletes an event batch after ten 500s, so what a Postgres outage answers decides
// whether queued telemetry survives it.

const post = (app: ReturnType<typeof createApp>) =>
  app.request('/v1/events', {
    body: '{}',
    headers: { authorization: 'Bearer cct_x', 'content-type': 'application/json' },
    method: 'POST',
  });

function appWithTokenLookup(findFirst: () => Promise<unknown>) {
  const deps = makeTestDeps();
  return createApp(makeTestConfig(), {
    ...deps,
    db: { ...deps.db, authToken: { findFirst } } as unknown as typeof deps.db,
  });
}

describe('a Postgres outage', () => {
  it('is a 503 with Retry-After, from the token lookup on (real client, closed port)', async () => {
    const db = createClient('postgresql://x:x@127.0.0.1:1/x');
    const res = await post(appWithTokenLookup(() => db.authToken.findFirst()));
    expect(res.status).toBe(503);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    // A raw query wraps the same failure differently (P2010), and so does a transaction.
    await expect(db.$queryRaw`SELECT 1`.catch(isUnavailable)).resolves.toBe(true);
    await expect(db.$transaction(async () => {}).catch(isUnavailable)).resolves.toBe(true);
  });

  it('leaves any other failure a 500', async () => {
    const res = await post(appWithTokenLookup(() => Promise.reject(new Error('a bug'))));
    expect(res.status).toBe(500);
    expect(res.headers.get('retry-after')).toBeNull();
  });
});

/** What Prisma 7 with the pg adapter throws for a server error (shapes copied from one). */
const prismaError = (code: string, cause: Record<string, unknown> = {}, message = '') =>
  Object.assign(new Error(message), {
    code,
    meta: { driverAdapterError: { cause, name: 'DriverAdapterError' } },
  });

describe('isUnavailable', () => {
  it.each<[string, unknown]>([
    ['starting up', prismaError('P2039', { code: '57P03', kind: 'postgres' })],
    ['terminated in a raw query', prismaError('P2010', { originalCode: '57P01' })],
    ['too many clients', prismaError('P2037', { originalCode: '53300' })],
    ['disk full', prismaError('P2039', { code: '53100', kind: 'postgres' })],
    ['pool timeout', prismaError('P2024')],
    ['a socket cut under a query', new Error('Connection terminated unexpectedly')],
    [
      'a dead client in a transaction',
      new Error('Client has encountered a connection error and is not queryable'),
    ],
    [
      'no transaction could start',
      prismaError(
        'P2028',
        {},
        'Transaction API error: Unable to start a transaction in the given time.',
      ),
    ],
    [
      'S3 refusing connections',
      new Error('x', { cause: Object.assign(new Error(), { code: 'ECONNREFUSED' }) }),
    ],
  ])('%s', (_name, err) => {
    expect(isUnavailable(err)).toBe(true);
  });

  it.each<[string, unknown]>([
    ['a unique violation', prismaError('P2002', { originalCode: '23505' })],
    ['bytes Postgres refuses', prismaError('P2039', { code: '22021', kind: 'postgres' })],
    ['a missing column', prismaError('P2010', { originalCode: '42703' })],
    ['a cancelled query', prismaError('P2010', { originalCode: '57014' })],
    [
      'a transaction that ran too long',
      prismaError(
        'P2028',
        {},
        'Transaction API error: A query cannot be executed on an expired transaction.',
      ),
    ],
    ['nothing at all', null],
  ])('is false for %s', (_name, err) => {
    expect(isUnavailable(err)).toBe(false);
  });

  it('survives a cause that points at itself', () => {
    const err = new Error('loop');
    err.cause = err;
    expect(isUnavailable(err)).toBe(false);
  });
});

describe('an object store that answers with its own outage', () => {
  const sdkError = (name: string, fault: 'client' | 'server', httpStatusCode: number) =>
    Object.assign(new Error(name), { $fault: fault, $metadata: { httpStatusCode }, name });

  it.each([
    ['503 without quorum', sdkError('ServiceUnavailable', 'server', 503)],
    ['500', sdkError('InternalError', 'server', 500)],
    ['a throttle', sdkError('SlowDown', 'client', 429)],
  ])('is unavailable for %s', (_name, err) => {
    expect(isUnavailable(err)).toBe(true);
  });

  it.each([
    ['a missing key', sdkError('NotFound', 'client', 404)],
    ['a refused credential', sdkError('AccessDenied', 'client', 403)],
  ])('is not unavailable for %s', (_name, err) => {
    expect(isUnavailable(err)).toBe(false);
  });
});
