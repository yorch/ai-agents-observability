/**
 * Helpers shared by the `me_*` read handlers (docs/mcp/DESIGN.md 4.1, 4.5).
 *
 * Handlers never build SQL. They call named functions from `@ai-agents-observability/queries`
 * with `ctx.principal.userId`, and they shape the result here. Every free-text value leaves
 * through `asUntrusted` / `textOrNull`, so the untrusted rule holds by construction.
 */

import type { Panel as PanelSchema } from '@ai-agents-observability/schemas';
import { asUntrusted, type Untrusted } from '@ai-agents-observability/schemas';
import type { z } from 'zod';

import { McpToolError, type ToolCtx } from '../../registry';

export type PanelT = z.infer<typeof PanelSchema>;
export type PanelUnit = PanelT['columns'][number]['unit'];
export type PanelCol = { key: string; label: string; unit: PanelUnit };
/** A panel cell: number, boolean, null, a label from our own code, or recorded text. */
export type PanelCell = number | boolean | null | string | Untrusted;

export const RANGE_DAYS = { '7d': 7, '30d': 30, '90d': 90 } as const;
export type RangeKey = keyof typeof RANGE_DAYS;

/** Start of the window a `range` names, relative to the call's clock. */
export function sinceFor(range: RangeKey, now: Date): Date {
  return new Date(now.getTime() - RANGE_DAYS[range] * 24 * 60 * 60 * 1000);
}

/** Recorded text, always wrapped. `null` stays `null`. */
export function textOrNull(value: string | null | undefined): Untrusted | null {
  return value === null || value === undefined ? null : asUntrusted(value);
}

export function text(value: string): Untrusted {
  return asUntrusted(value);
}

/** A finite number, or null. Never NaN or Infinity on the wire. */
export function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** A USD amount as a decimal string (the `numericString` wire form). */
export function usd(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(6) : '0.000000';
}

/** A BigInt or integer as a decimal string. */
export function bigString(value: bigint | number | null | undefined): string {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  return typeof value === 'number' && Number.isFinite(value) ? String(Math.trunc(value)) : '0';
}

export function iso(value: Date | null | undefined): string | null {
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null;
}

/** A calendar day (`YYYY-MM-DD`) from a timestamp, in UTC. */
export function day(value: Date): string {
  return value.toISOString().slice(0, 10);
}

export function panel(
  view: string,
  columns: PanelCol[],
  rows: PanelCell[][],
  extra: { hint?: string; truncated?: boolean } = {},
): PanelT {
  return {
    columns,
    rows: rows as PanelT['rows'],
    truncated: extra.truncated ?? false,
    view,
    ...(extra.hint ? { hint: extra.hint } : {}),
  };
}

/** Decode a keyset cursor into its offset. Absent means the first page. */
export async function offsetOf(ctx: ToolCtx, cursor: string | undefined): Promise<number> {
  if (cursor === undefined) {
    return 0;
  }
  const decoded = await ctx.cursor.decode<{ offset?: unknown }>(cursor);
  const offset = decoded.offset;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
    throw new McpToolError('invalid_input', 'The cursor is not valid for this request.');
  }
  return offset;
}

/**
 * Read `limit` rows starting at `offset` from a page-numbered named query.
 *
 * `fetchPage` is called with 1-based pages of `pageSize`. The cursor is an absolute offset,
 * so a page boundary and a `limit` that differs between calls both stay correct.
 */
export async function pageThrough<T>(
  fetchPage: (page: number) => Promise<{ items: readonly T[]; total: number }>,
  pageSize: number,
  offset: number,
  limit: number,
): Promise<{ items: T[]; total: number }> {
  const out: T[] = [];
  let page = Math.floor(offset / pageSize) + 1;
  let skip = offset % pageSize;
  let total = 0;
  for (;;) {
    const res = await fetchPage(page);
    total = res.total;
    for (const item of res.items.slice(skip)) {
      if (out.length >= limit) {
        break;
      }
      out.push(item);
    }
    skip = 0;
    if (out.length >= limit || res.items.length === 0 || page * pageSize >= total) {
      break;
    }
    page += 1;
  }
  return { items: out, total };
}

/** Next cursor for a page that ended at `end` (exclusive), or null when nothing follows. */
export async function nextCursor(ctx: ToolCtx, end: number, total: number): Promise<string | null> {
  return end < total ? await ctx.cursor.encode({ offset: end }) : null;
}
