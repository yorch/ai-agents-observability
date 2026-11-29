import { describe, expect, it, vi } from 'vitest';
import {
  AuditUnavailableError,
  auditInTx,
  normalizeJustification,
  WEB_CHANNEL,
  writeAudit,
  writeAuditStrict,
} from '../src';

const intent = { action: 'VIEW_TRANSCRIPT', actorUserId: 'a', targetSessionId: 's' } as const;
const meta = {
  ip: '1.2.3.4',
  requestId: 'r1',
  toolName: 'org_get_session_transcript',
  userAgent: 'ua',
};
const mcp = {
  clientId: 'client-1',
  familyId: 'f',
  jti: 'jti-1',
  kind: 'mcp',
  scopes: new Set(),
} as never;

function db(impl: () => Promise<unknown> = async () => ({})) {
  const create = vi.fn<(arg: { data: Record<string, unknown> }) => Promise<unknown>>(impl);
  return { create, db: { auditLog: { create } } as never };
}

describe('normalizeJustification', () => {
  it('trims and bounds', () => {
    expect(normalizeJustification(null)).toBeNull();
    expect(normalizeJustification('too short')).toBeNull();
    expect(normalizeJustification('  long enough text  ')).toBe('long enough text');
    expect(normalizeJustification('x'.repeat(1001))).toBeNull();
  });
});

describe('writeAudit', () => {
  it('web row has no context and nulls for omitted targets', async () => {
    const { create, db: d } = db();
    expect(await writeAudit(d, intent, meta, WEB_CHANNEL)).toBe(true);
    const data = create.mock.calls[0]?.[0].data;
    expect(data).toMatchObject({
      ip: '1.2.3.4',
      targetTeamId: null,
      targetUserId: null,
      userAgent: 'ua',
    });
    expect(data).not.toHaveProperty('context');
  });

  it('mcp row nests the AuditLogContext', async () => {
    const { create, db: d } = db();
    await writeAudit(d, intent, meta, mcp);
    expect(create.mock.calls[0]?.[0].data.context).toEqual({
      create: {
        channel: 'MCP',
        clientId: 'client-1',
        requestId: 'r1',
        tokenJti: 'jti-1',
        toolName: 'org_get_session_transcript',
      },
    });
  });

  it('never throws; reports false and calls onError, even if onError throws', async () => {
    const { db: d } = db(async () => {
      throw new Error('down');
    });
    const onError = vi.fn(() => {
      throw new Error('logger down');
    });
    expect(await writeAudit(d, intent, meta, WEB_CHANNEL, { onError })).toBe(false);
    expect(onError).toHaveBeenCalledOnce();
  });
});

describe('writeAuditStrict / auditInTx', () => {
  it('strict throws AuditUnavailableError with the cause', async () => {
    const cause = new Error('down');
    const { db: d } = db(async () => {
      throw cause;
    });
    const err = await writeAuditStrict(d, intent, meta, WEB_CHANNEL).catch((e) => e);
    expect(err).toBeInstanceOf(AuditUnavailableError);
    expect(err.cause).toBe(cause);
    expect(err.action).toBe('VIEW_TRANSCRIPT');
  });

  it('strict resolves on success', async () => {
    const { db: d } = db();
    await expect(writeAuditStrict(d, intent, meta, mcp)).resolves.toBeUndefined();
  });

  it('in-tx propagates the raw error so the transaction rolls back', async () => {
    const boom = new Error('constraint');
    const { db: d } = db(async () => {
      throw boom;
    });
    await expect(auditInTx(d, intent, meta, WEB_CHANNEL)).rejects.toBe(boom);
  });
});
