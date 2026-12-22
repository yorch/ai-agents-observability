import { WEB_CHANNEL } from '@ai-agents-observability/access';
import type { PrismaClient } from '@ai-agents-observability/db';
import { vi } from 'vitest';

import { type ActionCtx, webActionPolicy } from '../src/ctx';

/** Loose mock: every model method is a vi.fn the test configures. */
// biome-ignore lint/suspicious/noExplicitAny: test double
export type MockDb = Record<string, any>;

export function makeDb(
  role: { orgRole: string; deactivatedAt?: Date | null } | null = { orgRole: 'ORG_ADMIN' },
) {
  const db: MockDb = {
    // The locked live-actor read (`lockActor`: SELECT ... FOR NO KEY UPDATE). Records its
    // SQL text so tests can assert the lock is taken.
    $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
      db.lockSql.push(strings.join('?').replace(/\s+/g, ' ').trim());
      return role ? [{ deactivatedAt: null, ...role }] : [];
    }),
    alertChannelConfig: {
      create: vi.fn(),
      delete: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    alertEvent: { findUnique: vi.fn(), updateMany: vi.fn() },
    alertRule: { findUnique: vi.fn(), update: vi.fn() },
    auditLog: { create: vi.fn(async () => ({})) },
    jobConfig: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn(), upsert: vi.fn() },
    lockSql: [] as string[],
    modelPolicy: { findUnique: vi.fn(), upsert: vi.fn() },
    user: {
      findUnique: vi.fn(async () => (role ? { deactivatedAt: null, ...role } : null)),
    },
  };
  // The transaction hands the same object to the callback; a thrown error
  // propagates exactly as a rollback would.
  db.$transaction = vi.fn(async (fn: (tx: MockDb) => unknown) => fn(db));
  return db;
}

export function makeCtx(db: MockDb, overrides: Partial<ActionCtx> = {}): ActionCtx {
  return {
    actor: { channel: WEB_CHANNEL, userId: 'admin-1' },
    allRunsDb: () => db as unknown as PrismaClient,
    db: db as unknown as PrismaClient,
    meta: { ip: null, userAgent: null },
    now: () => new Date('2026-01-01T00:00:00Z'),
    policy: webActionPolicy(),
    ...overrides,
  };
}

/** The audit rows written so far, as `{action, justification}`. */
export function audits(db: MockDb): { action: string; justification: string | null }[] {
  return db.auditLog.create.mock.calls.map(
    (c: [{ data: { action: string; justification: string | null } }]) => ({
      action: c[0].data.action,
      justification: c[0].data.justification,
    }),
  );
}

export const publicResolve = async () => ['93.184.216.34'];
