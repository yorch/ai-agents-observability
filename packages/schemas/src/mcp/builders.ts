// Small builders so each tool definition states only what is specific to it. They fill
// the annotation, audit and limit defaults that the consistency test then verifies.

import type { z } from 'zod';

import {
  defineToolMeta,
  MAX_RESULT_BYTES,
  MAX_TRANSCRIPT_PAGE_BYTES,
  type McpAuditAction,
  type RateClass,
  type ToolMeta,
} from './tool-def';

type Common<I extends z.ZodType, O extends z.ZodType> = Pick<
  ToolMeta<I, O>,
  | 'name'
  | 'title'
  | 'description'
  | 'input'
  | 'output'
  | 'scopes'
  | 'scopesFor'
  | 'adminBypassScopes'
  | 'access'
  | 'tier'
  | 'tierFor'
>;

export type ReadDef<I extends z.ZodType, O extends z.ZodType> = Omit<Common<I, O>, 'tier'> & {
  tier?: 1 | 2;
  audit?: { action: McpAuditAction };
  rate?: RateClass;
  maxBytes?: number;
};

/** A read-only tool. `audit` present means "A": row awaited before data is returned. */
export function read<I extends z.ZodType, O extends z.ZodType>(def: ReadDef<I, O>): ToolMeta<I, O> {
  const { audit, rate, maxBytes, tier, ...rest } = def;
  const rateClass = rate ?? 'cheap';
  return defineToolMeta<I, O>({
    ...rest,
    annotations: {
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
      readOnlyHint: true,
    },
    audit: audit ? 'before_read' : 'none',
    auditAction: audit?.action ?? null,
    kind: 'read',
    limits: {
      maxBytes:
        maxBytes ?? (rateClass === 'transcript' ? MAX_TRANSCRIPT_PAGE_BYTES : MAX_RESULT_BYTES),
      rate: rateClass,
    },
    tier: tier ?? 1,
  });
}

export type WriteDef<I extends z.ZodType, O extends z.ZodType> = Common<I, O> & {
  /** Written in the same transaction as the change; null only with `auditDeferred`. */
  auditAction: McpAuditAction | null;
  auditDeferred?: string;
  destructive?: boolean;
  idempotent: boolean;
};

/** A write tool (confirm-gated, audited in the write transaction). */
export function write<I extends z.ZodType, O extends z.ZodType>(
  def: WriteDef<I, O>,
): ToolMeta<I, O> {
  const { auditAction, auditDeferred, destructive, idempotent, ...rest } = def;
  return defineToolMeta<I, O>({
    ...rest,
    annotations: {
      destructiveHint: destructive ?? false,
      idempotentHint: idempotent,
      openWorldHint: false,
      readOnlyHint: false,
    },
    audit: auditAction ? 'in_tx' : 'none',
    auditAction,
    ...(auditDeferred ? { auditDeferred } : {}),
    kind: 'write',
    limits: { maxBytes: MAX_RESULT_BYTES, rate: 'write' },
  });
}
