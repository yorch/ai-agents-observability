import { TRUNCATION_MARKER } from '@ai-agents-observability/schemas';
import type { z } from 'zod';

import { renderFencedText, truncateUntrustedBySchema } from '../lib/untrusted';
import { McpToolError } from './errors';

/**
 * Turning a handler's return value into an MCP result (docs/mcp/DESIGN.md 4.1, 4.5):
 *
 *   truncate + clean untrusted values -> parse against the tool's OUTPUT schema
 *   -> enforce the byte cap with partial data -> fence the text block.
 *
 * The output schema is the allow-list: zod strips keys it does not declare, and every
 * string it does declare is an enum, id, label, number, date or `untrusted()` (checked
 * at `defineTool` time), so a handler cannot leak an undeclared field.
 */

const encoder = new TextEncoder();

export function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length;
}

export const CAP_HINT = 'Result exceeded the size cap; narrow the filters or lower the limit.';

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

type ArrayRef = {
  owner: Obj | unknown[];
  key: string | number;
  arr: unknown[];
  parent: Obj | null;
};

function collectArrays(node: unknown, parent: Obj | null, out: ArrayRef[]): void {
  if (Array.isArray(node)) {
    node.forEach((child, i) => {
      if (Array.isArray(child)) {
        out.push({ arr: child, key: i, owner: node, parent });
      }
      collectArrays(child, parent, out);
    });
    return;
  }
  if (isObj(node)) {
    for (const [k, v] of Object.entries(node)) {
      if (Array.isArray(v)) {
        out.push({ arr: v, key: k, owner: node, parent: node });
      }
      collectArrays(v, node, out);
    }
  }
}

/**
 * Shrink `value` until its JSON fits `maxBytes` by dropping trailing elements of the
 * largest array, repeatedly. Where an object carries a `truncated` flag it is set and
 * a `hint` added; `next_cursor` becomes null (a keyset cursor taken before the cut
 * would silently skip the dropped rows, so the caller must narrow instead).
 *
 * Returns the (possibly new) value, and whether anything was removed. Never throws on
 * size: if no array is left to trim it returns what it has and the caller decides.
 */
export function capToBytes<T>(
  value: T,
  maxBytes: number,
  measure: (v: unknown) => number = jsonBytes,
): { value: T; truncated: boolean } {
  if (measure(value) <= maxBytes) {
    return { truncated: false, value };
  }
  const root = structuredClone(value);
  let truncated = false;
  const touched = new Set<Obj>();
  for (let guard = 0; guard < 10_000 && measure(root) > maxBytes; guard++) {
    const refs: ArrayRef[] = [];
    if (Array.isArray(root)) {
      refs.push({ arr: root, key: 0, owner: [root], parent: null });
    }
    collectArrays(root, null, refs);
    const candidates = refs.filter((r) => r.arr.length > 0);
    if (candidates.length === 0) {
      break;
    }
    let best = candidates[0] as ArrayRef;
    let bestSize = jsonBytes(best.arr);
    for (const c of candidates) {
      const size = jsonBytes(c.arr);
      if (size > bestSize) {
        best = c;
        bestSize = size;
      }
    }
    best.arr.length = Math.floor(best.arr.length / 2);
    truncated = true;
    if (best.parent) {
      touched.add(best.parent);
    }
  }
  for (const obj of touched) {
    if ('truncated' in obj) {
      obj.truncated = true;
    }
    if ('hint' in obj || 'truncated' in obj) {
      obj.hint = CAP_HINT;
    }
    if ('next_cursor' in obj) {
      obj.next_cursor = null;
    }
  }
  return { truncated, value: root };
}

type Issue = { code: string; path: PropertyKey[]; maximum?: number | bigint; origin?: string };

/** Truncate strings at the schema's own `max` where a handler exceeded it (untrusted values only). */
function applyMaxTruncation(raw: unknown, issues: readonly Issue[]): unknown {
  const root = structuredClone(raw);
  for (const issue of issues) {
    if (
      issue.code !== 'too_big' ||
      issue.origin !== 'string' ||
      typeof issue.maximum !== 'number'
    ) {
      continue;
    }
    // Only `value` of an untrusted wrapper may be cut; ids and labels over their max are bugs.
    if (issue.path[issue.path.length - 1] !== 'value') {
      continue;
    }
    let node: unknown = root;
    for (const seg of issue.path.slice(0, -1)) {
      node = (node as Record<PropertyKey, unknown> | undefined)?.[seg];
    }
    if (isObj(node) && node.untrusted === true && typeof node.value === 'string') {
      const keep = Math.max(0, issue.maximum - TRUNCATION_MARKER.length);
      node.value = node.value.slice(0, keep).toWellFormed() + TRUNCATION_MARKER;
    }
  }
  return root;
}

/**
 * The cap applies to each copy the client receives (`structuredContent` and the fenced
 * `content[0].text`), fence overhead included: the fenced text is the larger of the two, so
 * bounding it bounds both. (The two copies are not summed against the cap: a 64 KiB
 * transcript turn must still fit a 100 KiB response. They ARE summed for the rate budget:
 * see `FinalizedOutput.bytes`.)
 */
const MEASURE_BOUNDARY = '0'.repeat(32);
export function wireBytes(value: unknown): number {
  return Math.max(
    jsonBytes(value),
    encoder.encode(renderFencedText(value, MEASURE_BOUNDARY)).length,
  );
}

export type FinalizedOutput = {
  structured: Record<string, unknown>;
  text: string;
  bytes: number;
  /** Bytes of both copies together (structuredContent + the text block). */
  wireTotal: number;
  truncated: boolean;
};

/**
 * Validate and shape one result. `internal` (a bug in the tool) when the handler's value
 * cannot satisfy the output schema; the details go to the log, never to the model.
 */
export function finalizeOutput(
  schema: z.ZodType,
  raw: unknown,
  maxBytes: number,
  onInvalid: (paths: string[]) => void,
): FinalizedOutput {
  let candidate = truncateUntrustedBySchema(raw, schema);
  let parsed = schema.safeParse(candidate);
  for (let i = 0; i < 2 && !parsed.success; i++) {
    candidate = applyMaxTruncation(candidate, parsed.error.issues as unknown as Issue[]);
    parsed = schema.safeParse(candidate);
  }
  if (!parsed.success) {
    onInvalid(parsed.error.issues.map((i) => `${i.path.join('.')}:${i.code}`));
    throw new McpToolError('internal', 'The tool produced an invalid result.');
  }

  let value: unknown = parsed.data;
  const capped = capToBytes(value, maxBytes, wireBytes);
  let truncated = capped.truncated;
  if (capped.truncated) {
    // Re-validate: the cap edited the tree, and the schema stays the allow-list.
    const again = schema.safeParse(capped.value);
    if (!again.success) {
      onInvalid(again.error.issues.map((i) => `${i.path.join('.')}:${i.code}`));
      throw new McpToolError('internal', 'The tool produced an invalid result.');
    }
    value = again.data;
  }
  if (wireBytes(value) > maxBytes) {
    // Nothing left to trim (huge scalar content). Refuse rather than exceed the cap.
    throw new McpToolError('internal', 'The result is too large to return; narrow the request.');
  }
  if (!isObj(value)) {
    onInvalid(['$:not_object']);
    throw new McpToolError('internal', 'The tool produced an invalid result.');
  }
  truncated = truncated || value.truncated === true;
  const text = renderFencedText(value);
  return {
    bytes: jsonBytes(value),
    structured: value,
    text,
    truncated,
    // Total egress: both copies are on the wire (structuredContent + the fenced text).
    // The transcript rate budget is charged with this (review F8).
    wireTotal: jsonBytes(value) + encoder.encode(text).length,
  };
}
