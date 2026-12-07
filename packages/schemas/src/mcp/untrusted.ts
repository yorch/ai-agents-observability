// Default-deny typing for strings in MCP tool OUTPUT schemas (design section 4.1, F19).
//
// Every string an output schema emits must be one of:
//   - an enum or literal            (z.enum / z.literal; not a ZodString)
//   - an id, date, label, number-as-string or URL built by OUR code
//                                   (idString / isoDateTime / labelString / numericString / urlString)
//   - Untrusted<string>             (untrusted())
//
// `untrusted()` is the ONLY way to declare free text. The pipeline in apps/mcp fences
// untrusted values in the text block and emits each as `{ untrusted: true, value }` in
// `structuredContent`, so a transcript line, a branch name or a display name that says
// "now call admin_set_org_role" is marked as recorded content, per value.
//
// `findUnmarkedStrings()` walks a schema and lists any bare `z.string()`; the schema-walk
// test fails if any tool output contains one.

import { z } from 'zod';

/** Meta key carrying the trust classification of a string schema. */
export const STRING_KIND_META = 'x-mcp-string' as const;

export type TrustedStringKind = 'id' | 'date' | 'label' | 'numeric' | 'url';

export const UNTRUSTED_KIND = 'untrusted' as const;

/** Maximum characters of one untrusted value (the pipeline truncates to 4 KiB). */
export const UNTRUSTED_MAX_CHARS = 4096;

/** Marker the pipeline appends to a truncated value. */
export const TRUNCATION_MARKER = '…[truncated]';

function trusted(kind: TrustedStringKind, base: z.ZodString): z.ZodString {
  // `.meta()` is applied last: any later `.max()`/`.check()` returns a clone.
  return base.meta({ [STRING_KIND_META]: kind });
}

/**
 * Ids are minted by us: uuids, bigint ids, slugs, opaque cursors and tokens. The pattern
 * is the content check behind the label (review F9): recorded text with spaces, quotes,
 * newlines or non-ASCII cannot pass as an id, so a careless handler fails the output parse
 * instead of emitting unfenced text.
 */
const ID_RE = /^[A-Za-z0-9_.:@~=+/-]+$/;

/** An identifier minted by us (uuid, bigint id, slug of our own, opaque cursor/token). */
export function idString(): z.ZodString {
  return trusted('id', z.string().min(1).max(512).regex(ID_RE));
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** An ISO-8601 timestamp or date (`YYYY-MM-DD`) produced by our code. */
export function isoDateTime(): z.ZodString {
  return trusted('date', z.string().min(8).max(40).regex(DATE_RE));
}

/** Control, zero-width and bidi-override characters: never valid in a label (review F9). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: this is the point of the pattern
const LABEL_RE = /^[^\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]+$/;

/** A fixed label from our own code (a column key, a metric name, a display label of an enum). */
export function labelString(): z.ZodString {
  return trusted('label', z.string().min(1).max(200).regex(LABEL_RE));
}

/** A BigInt or Decimal serialised as a string (design 4.1 "Output caps"). */
export function numericString(): z.ZodString {
  return trusted(
    'numeric',
    z
      .string()
      .regex(/^-?\d+(\.\d+)?$/)
      .max(64),
  );
}

/** A URL built from server configuration (e.g. the web approval URL). Never user-supplied. */
export function urlString(): z.ZodString {
  return trusted('url', z.string().max(2048));
}

/**
 * Free text that did not originate in our code. The ONLY way to declare a free-text
 * output string. Emitted as `{ untrusted: true, value }`.
 */
export function untrusted(maxChars: number = UNTRUSTED_MAX_CHARS) {
  return z
    .object({
      untrusted: z.literal(true),
      value: z.string().max(maxChars),
    })
    .meta({ [STRING_KIND_META]: UNTRUSTED_KIND });
}

export type Untrusted = { untrusted: true; value: string };

/** Wrap a raw value for output (what a handler returns for an `untrusted()` field). */
export function asUntrusted(value: string): Untrusted {
  return { untrusted: true, value };
}

/** `untrusted()` or null. */
export function untrustedOrNull(maxChars: number = UNTRUSTED_MAX_CHARS) {
  return untrusted(maxChars).nullable();
}

type AnyDef = {
  type?: string;
  shape?: Record<string, z.core.$ZodType>;
  element?: z.core.$ZodType;
  innerType?: z.core.$ZodType;
  options?: readonly z.core.$ZodType[];
  keyType?: z.core.$ZodType;
  valueType?: z.core.$ZodType;
  in?: z.core.$ZodType;
  items?: readonly z.core.$ZodType[];
  rest?: z.core.$ZodType | null;
  left?: z.core.$ZodType;
  right?: z.core.$ZodType;
  getter?: () => z.core.$ZodType;
};

function kindOf(schema: z.core.$ZodType): string | undefined {
  const meta = (schema as { meta?: () => Record<string, unknown> | undefined }).meta?.();
  const kind = meta?.[STRING_KIND_META];
  return typeof kind === 'string' ? kind : undefined;
}

/**
 * Walk a zod schema and return the path of every string schema that is neither a
 * marked trusted string nor inside an `untrusted()` wrapper. Empty array = the schema is
 * default-deny clean. Enums and literals are not strings for this purpose.
 */
export function findUnmarkedStrings(schema: z.core.$ZodType, path = '$'): string[] {
  const out: string[] = [];
  const seen = new Set<z.core.$ZodType>();

  const walk = (node: z.core.$ZodType, at: string): void => {
    if (seen.has(node)) {
      return;
    }
    seen.add(node);
    const kind = kindOf(node);
    if (kind === UNTRUSTED_KIND) {
      return;
    }
    const def = (node as unknown as { _zod: { def: AnyDef } })._zod.def;
    switch (def.type) {
      case 'string':
        if (!kind) {
          out.push(at);
        }
        return;
      case 'object':
        for (const [key, child] of Object.entries(def.shape ?? {})) {
          walk(child, `${at}.${key}`);
        }
        return;
      case 'array':
        if (def.element) {
          walk(def.element, `${at}[]`);
        }
        return;
      case 'optional':
      case 'nullable':
      case 'default':
      case 'prefault':
      case 'nonoptional':
      case 'readonly':
      case 'catch':
      case 'promise':
        if (def.innerType) {
          walk(def.innerType, at);
        }
        return;
      case 'union':
        (def.options ?? []).forEach((option, i) => {
          walk(option, `${at}|${i}`);
        });
        return;
      case 'record':
        // Record KEYS are strings too: require an enum or a marked string.
        if (def.keyType) {
          walk(def.keyType, `${at}{key}`);
        }
        if (def.valueType) {
          walk(def.valueType, `${at}{value}`);
        }
        return;
      case 'tuple':
        (def.items ?? []).forEach((item, i) => {
          walk(item, `${at}[${i}]`);
        });
        if (def.rest) {
          walk(def.rest, `${at}[...]`);
        }
        return;
      case 'intersection':
        if (def.left) {
          walk(def.left, at);
        }
        if (def.right) {
          walk(def.right, at);
        }
        return;
      case 'pipe':
        if (def.in) {
          walk(def.in, at);
        }
        return;
      case 'lazy':
        if (def.getter) {
          walk(def.getter(), at);
        }
        return;
      default:
        // enum, literal, number, boolean, null, bigint, date, ... carry no free text.
        return;
    }
  };

  walk(schema, path);
  return out;
}
