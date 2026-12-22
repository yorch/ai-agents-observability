import type { z } from 'zod';

/**
 * Turn a failed input parse into lines a caller can act on: which argument, what is wrong,
 * and for an argument that does not exist, the ones it may have meant.
 *
 * The lines reach the model unfenced, so they never carry a VALUE the caller sent. Argument
 * NAMES are the caller's own too, and are repeated only when they look like an identifier.
 */

type Issue = z.core.$ZodIssue;
type Def = {
  type?: string;
  element?: z.core.$ZodType;
  innerType?: z.core.$ZodType;
  options?: readonly z.core.$ZodType[];
  shape?: Record<string, z.core.$ZodType>;
};

const MAX_LINES = 10;
const MAX_LINE_CHARS = 600;
const READABLE_NAME = /^[A-Za-z0-9_-]{1,64}$/;

function defOf(schema: z.core.$ZodType): Def {
  return (schema as unknown as { _zod: { def: Def } })._zod.def;
}

/** The fields of every object `schema` can be, looking through unions and wrappers. */
function fieldsOf(schema: z.core.$ZodType): Map<string, z.core.$ZodType> {
  const def = defOf(schema);
  if (def.shape) {
    return new Map(Object.entries(def.shape));
  }
  if (def.innerType) {
    return fieldsOf(def.innerType);
  }
  return new Map((def.options ?? []).flatMap((o) => [...fieldsOf(o)]));
}

/** The arguments accepted at `path` (the root, or an object nested in the arguments). */
function acceptedAt(schema: z.core.$ZodType, path: readonly PropertyKey[]): string[] {
  let at: z.core.$ZodType | undefined = schema;
  for (const key of path) {
    at = typeof key === 'number' ? defOf(at).element : fieldsOf(at).get(String(key));
    if (!at) {
      return [];
    }
  }
  return [...fieldsOf(at).keys()];
}

function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next.push(
        Math.min(
          (row[j] as number) + 1,
          (next[j - 1] as number) + 1,
          (row[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1),
        ),
      );
    }
    row = next;
  }
  return row[b.length] as number;
}

const plain = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Up to three accepted names that `name` may stand for, closest first. */
export function closeMatches(name: string, accepted: readonly string[]): string[] {
  const n = plain(name);
  return accepted
    .map((option) => {
      const o = plain(option);
      // `agent` for `agent_type`, `sessionIdentifier` for `session_id`.
      const contained = Math.min(n.length, o.length) >= 3 && (o.includes(n) || n.includes(o));
      return { option, score: contained ? 1 : editDistance(n, o) };
    })
    .filter(({ option, score }) => score <= Math.max(1, Math.floor(plain(option).length / 3)))
    .sort((a, b) => a.score - b.score)
    .slice(0, 3)
    .map(({ option }) => option);
}

function unknownArguments(schema: z.core.$ZodType, issue: Issue & { keys: string[] }): string[] {
  const accepted = acceptedAt(schema, issue.path);
  const at = issue.path.length > 0 ? `${issue.path.map(String).join('.')}.` : '';
  const list =
    accepted.length > 0 ? ` Accepted: ${accepted.join(', ')}.` : ' This tool takes no arguments.';
  return issue.keys.slice(0, MAX_LINES).map((key) => {
    if (!READABLE_NAME.test(key)) {
      return `An argument name is not readable.${list}`;
    }
    const close = closeMatches(key, accepted);
    const hint = close.length > 0 ? ` Did you mean ${close.join(' or ')}?` : '';
    return `${at}${key}: unknown argument.${hint}${list}`;
  });
}

export function describeInputIssues(schema: z.core.$ZodType, issues: readonly Issue[]): string[] {
  return issues
    .flatMap((issue) => {
      if (issue.code === 'unrecognized_keys') {
        return unknownArguments(schema, issue as Issue & { keys: string[] });
      }
      const where = issue.path.map(String).join('.');
      const what = issue.message.endsWith('received undefined') ? 'is required' : issue.message;
      return [where === '' ? what : `${where}: ${what}`];
    })
    .slice(0, MAX_LINES)
    .map((line) => line.slice(0, MAX_LINE_CHARS));
}
