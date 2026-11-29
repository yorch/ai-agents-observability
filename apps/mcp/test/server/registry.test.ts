import {
  confirmFields,
  defineToolMeta,
  MAX_RESULT_BYTES,
  writeResult,
} from '@ai-agents-observability/schemas';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { defineTool, inputHasConfirm } from '../../src/tools/registry';

const base = {
  access: 'any',
  annotations: {
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
    readOnlyHint: false,
  },
  audit: 'in_tx',
  auditAction: 'PRIVACY_POLICY_CHANGED',
  description: 'Union write.',
  kind: 'write',
  limits: { maxBytes: MAX_RESULT_BYTES, rate: 'write' },
  output: writeResult(z.object({ ok: z.boolean() })),
  scopes: ['me:write'],
  tier: 1,
  title: 'Union write',
} as const;

const preview = async () => ({ diff: [], will_change: 'x' });
const handler = async () => ({}) as never;

describe('confirm detection on write inputs', () => {
  it('accepts an object and a discriminated union whose every option carries confirm', () => {
    const plain = z.object({ ...confirmFields, a: z.string() });
    const union = z.discriminatedUnion('kind', [
      z.object({ ...confirmFields, kind: z.literal('a') }),
      z.object({ ...confirmFields, kind: z.literal('b'), n: z.number() }),
    ]);
    expect(inputHasConfirm(plain)).toBe(true);
    expect(inputHasConfirm(union)).toBe(true);
    const meta = defineToolMeta({ ...base, input: union, name: 'test_union_write' });
    expect(() => defineTool(meta as never, handler as never, { preview })).not.toThrow();
  });

  it('rejects a union with one option lacking confirm, and inputs with none', () => {
    const union = z.discriminatedUnion('kind', [
      z.object({ ...confirmFields, kind: z.literal('a') }),
      z.object({ kind: z.literal('b') }),
    ]);
    expect(inputHasConfirm(union)).toBe(false);
    expect(inputHasConfirm(z.object({ a: z.string() }))).toBe(false);
    expect(inputHasConfirm(z.string())).toBe(false);
    const meta = defineToolMeta({ ...base, input: union, name: 'test_bad_union_write' });
    expect(() => defineTool(meta as never, handler as never, { preview })).toThrow(/confirm/);
  });

  it('looks through intersections, optional and pipes', () => {
    const withC = z.object({ ...confirmFields });
    expect(inputHasConfirm(z.intersection(withC, z.object({ x: z.number() })))).toBe(true);
    expect(inputHasConfirm(withC.optional())).toBe(true);
    expect(inputHasConfirm(withC.transform((v) => v))).toBe(true);
  });
});
