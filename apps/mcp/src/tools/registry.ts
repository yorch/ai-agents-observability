import { hashCanonicalArgs } from '@ai-agents-observability/oauth';
import {
  type AnyToolMeta,
  findUnmarkedStrings,
  TOOL_BY_NAME,
  type ToolMeta,
} from '@ai-agents-observability/schemas';
import type { z } from 'zod';
import type { RegisteredTool, ToolCtx, ToolOptions } from '../server/types';
import { TOOL_GROUPS } from './groups';

/**
 * The tool registry and the one way to define a tool (docs/mcp/DESIGN.md 4.5).
 *
 * HOW TOOL TASKS (M20-M23) USE THIS
 *
 *   // apps/mcp/src/tools/<area>/index.ts
 *   import { asUntrusted, defineTool, McpToolError, type RegisteredTool } from '../registry';
 *   import { meGetProfile } from '@ai-agents-observability/schemas';   // the catalogue meta
 *
 *   export const tools: readonly RegisteredTool[] = [
 *     defineTool(meGetProfile, async (ctx, input) => { ... return output; }),
 *     defineTool(someWrite, handler, { preview, beforeImage, resolveFacts, resolveAccess }),
 *   ];
 *
 * and add ONE line for the group to `./groups.ts`. Nothing else is needed: the pipeline
 * (scope, role, rate limit, input parse, confirm/consume, in-tx live check, audit, output
 * parse, size cap, untrusted fencing) wraps every handler, so no tool can skip a step.
 *
 * `defineTool` only builds and validates the definition; `registerAllTools()` registers
 * every group lazily (first request or boot), so importing this module has no side
 * effects and tests can build isolated registries.
 */

export { asUntrusted } from '@ai-agents-observability/schemas';
export {
  ACTION_ERROR_TO_TOOL_ERROR,
  invalidCursor,
  isMcpToolError,
  McpToolError,
  toolErrorFromAction,
  unwrapAction,
} from '../server/errors';
export type {
  BoundCursor,
  DiffEntry,
  DiffValue,
  RegisteredTool,
  ToolAuditIntent,
  ToolCtx,
  ToolOptions,
  ToolPreview,
} from '../server/types';
export { hashCanonicalArgs as hashBeforeImage };

const TOOL_NAME_RE = /^[a-z]+(?:_[a-z0-9]+)+$/;
const TARGET_DEPENDENT_RULES = new Set(['lead', 'lead_strict', 'org_session']);

type InputDef = {
  type?: string;
  shape?: Record<string, unknown>;
  options?: readonly z.core.$ZodType[];
  innerType?: z.core.$ZodType;
  in?: z.core.$ZodType;
  left?: z.core.$ZodType;
  right?: z.core.$ZodType;
  getter?: () => z.core.$ZodType;
};

/**
 * True when every way of satisfying `schema` carries a `confirm` field: an object with the
 * key, a union or discriminated union where EVERY option has it (design 4.5: a write must
 * not have a branch that skips the preview step), an intersection where either side has it,
 * or a wrapper (pipe, optional, lazy) around one.
 */
export function inputHasConfirm(schema: z.core.$ZodType): boolean {
  const def = (schema as unknown as { _zod: { def: InputDef } })._zod.def;
  switch (def.type) {
    case 'object':
      return !!def.shape && 'confirm' in def.shape;
    case 'union':
      return (def.options ?? []).length > 0 && (def.options ?? []).every(inputHasConfirm);
    case 'intersection':
      return (
        (!!def.left && inputHasConfirm(def.left)) || (!!def.right && inputHasConfirm(def.right))
      );
    case 'pipe':
      return !!def.in && inputHasConfirm(def.in);
    case 'optional':
    case 'nullable':
    case 'default':
    case 'readonly':
      return !!def.innerType && inputHasConfirm(def.innerType);
    case 'lazy':
      return !!def.getter && inputHasConfirm(def.getter());
    default:
      return false;
  }
}

/**
 * Build a tool. Throws at definition time (so a mistake fails at boot and in the tool's
 * own test, never at a user's call) when:
 *  - the output schema declares a free-text string that is not `untrusted()` (default-deny);
 *  - a write tool has no `confirm` input field or no `preview`;
 *  - a target-dependent access rule (`lead`, `lead_strict`, `org_session`) has no
 *    `resolveAccess`.
 */
export function defineTool<I extends z.ZodType, O extends z.ZodType, A = unknown>(
  meta: ToolMeta<I, O>,
  handler: (ctx: ToolCtx<A>, input: z.infer<I>) => Promise<z.infer<O>>,
  options: ToolOptions<z.infer<I>, A> = {},
): RegisteredTool {
  if (!TOOL_NAME_RE.test(meta.name)) {
    throw new Error(`tool name "${meta.name}" must be <area>_<verb>_<noun> snake_case`);
  }
  const unmarked = findUnmarkedStrings(meta.output);
  if (unmarked.length > 0) {
    throw new Error(
      `tool ${meta.name}: output declares non-untrusted free strings at ${unmarked.join(', ')}`,
    );
  }
  if (meta.kind === 'write') {
    if (!inputHasConfirm(meta.input)) {
      throw new Error(`write tool ${meta.name} must take a required boolean "confirm" input`);
    }
    if (!options.preview) {
      throw new Error(`write tool ${meta.name} must supply options.preview`);
    }
  }
  if (TARGET_DEPENDENT_RULES.has(meta.access) && !options.resolveAccess) {
    throw new Error(`tool ${meta.name}: access "${meta.access}" requires options.resolveAccess`);
  }
  return {
    handler: handler as unknown as RegisteredTool['handler'],
    meta: meta as unknown as AnyToolMeta,
    options: options as unknown as RegisteredTool['options'],
  };
}

export type ToolRegistryOptions = {
  /** Tests register synthetic tools that are not in the ToolMeta catalogue. */
  allowUncatalogued?: boolean;
};

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();
  private readonly allowUncatalogued: boolean;

  constructor(opts: ToolRegistryOptions = {}) {
    this.allowUncatalogued = opts.allowUncatalogued ?? false;
  }

  /**
   * Register a tool. The meta must BE the catalogue entry (identity, not just the
   * name), so a tool cannot weaken its scopes, tier or access rule locally.
   */
  register(tool: RegisteredTool): void {
    const { name } = tool.meta;
    if (this.tools.has(name)) {
      throw new Error(`tool ${name} is already registered`);
    }
    if (!this.allowUncatalogued && TOOL_BY_NAME.get(name) !== tool.meta) {
      throw new Error(`tool ${name} is not the entry from the ToolMeta catalogue`);
    }
    this.tools.set(name, tool);
  }

  get(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  list(): RegisteredTool[] {
    return [...this.tools.values()];
  }

  get size(): number {
    return this.tools.size;
  }
}

/** The process-wide registry `apps/mcp/src/index.ts` serves. */
export const defaultRegistry = new ToolRegistry();

export function registerTool(tool: RegisteredTool, registry: ToolRegistry = defaultRegistry): void {
  registry.register(tool);
}

const loaded = new WeakMap<ToolRegistry, Promise<void>>();

/**
 * Register every tool group listed in `./groups.ts`. Idempotent per registry, and a
 * failed load is not cached. Later tasks extend `groups.ts`, not this function.
 */
export function registerAllTools(registry: ToolRegistry = defaultRegistry): Promise<void> {
  const existing = loaded.get(registry);
  if (existing) {
    return existing;
  }
  const attempt = (async () => {
    for (const load of TOOL_GROUPS) {
      const mod = await load();
      for (const tool of mod.tools) {
        registry.register(tool);
      }
    }
  })();
  loaded.set(registry, attempt);
  attempt.catch(() => {
    if (loaded.get(registry) === attempt) {
      loaded.delete(registry);
    }
  });
  return attempt;
}
