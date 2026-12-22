import type { AgentType } from '@ai-agents-observability/db';
import {
  ADAPTER_AGENT_TYPES,
  agentDisplayName,
  DEFAULT_CHEAP_CATEGORIES,
  MODEL_TIERS,
  type ModelTier,
  parseTierOverrides,
  TOOL_CATEGORIES,
} from '@ai-agents-observability/schemas';

import type { ActionCtx } from './ctx';
import { type ActionOutcome, actionFail } from './errors';
import { adminWrite, auditAdmin } from './live-admin';

/**
 * Model-policy writes (M10b, E8). Unlike the retention editor there is no row to
 * update: a policy row only exists once an admin has saved something for that
 * agent, so every write is an `upsert` keyed on agentType. Live admin re-check
 * and the `MODEL_POLICY_CHANGED` audit row (with a before/after summary) are in
 * the write transaction.
 */

// Caps on admin free text. `allowed_models` is scanned per event by the ingest
// alert sweep and echoed into an audit justification, so an unbounded paste
// would bloat both. A model id far longer than this is a typo.
export const MAX_ENTRY_LENGTH = 128;
export const MAX_ENTRIES = 100;
// Leaves room for the surrounding prose inside the 1000-char justification bound.
const AUDIT_LIST_CHARS = 350;

/** Writable agents are the ones the page renders (an adapter exists). */
export function parseAgentType(raw: unknown): AgentType | null {
  const value = String(raw ?? '');
  return (ADAPTER_AGENT_TYPES as readonly string[]).includes(value) ? (value as AgentType) : null;
}

function isModelTier(value: string): value is ModelTier {
  return (MODEL_TIERS as readonly string[]).includes(value);
}

function summarizeList(entries: readonly string[]): string {
  const joined = entries.join(', ');
  return joined.length <= AUDIT_LIST_CHARS ? joined : `${joined.slice(0, AUDIT_LIST_CHARS)}…`;
}

/** Comma-separated text or a list -> trimmed, de-duplicated entries. */
export function parseModelList(raw: string | readonly string[] | null | undefined): string[] {
  const parts = typeof raw === 'string' ? raw.split(',') : [...(raw ?? [])];
  return [...new Set(parts.map((e) => e.trim()).filter((e) => e.length > 0))];
}

// Model ids as price tables and providers spell them: no spaces or punctuation beyond these.
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]*$/;

export type ModelListIssue =
  | { kind: 'too_many' }
  /** `index` counts the parsed entries from 0. */
  | { index: number; kind: 'not_an_id' | 'too_long' };

/** What keeps a parsed list from being saved. MCP words it itself: it must not echo an entry. */
export function modelListIssue(
  entries: readonly string[],
  opts: { ids: boolean },
): ModelListIssue | null {
  if (entries.length > MAX_ENTRIES) {
    return { kind: 'too_many' };
  }
  const long = entries.findIndex((e) => e.length > MAX_ENTRY_LENGTH);
  if (long >= 0) {
    return { index: long, kind: 'too_long' };
  }
  const invalid = opts.ids ? entries.findIndex((e) => !MODEL_ID.test(e)) : -1;
  return invalid >= 0 ? { index: invalid, kind: 'not_an_id' } : null;
}

/** Why the list cannot be saved as typed, or null. Nothing is dropped silently. */
function listProblem(entries: readonly string[], noun: 'categories' | 'models'): string | null {
  const issue = modelListIssue(entries, { ids: noun === 'models' });
  switch (issue?.kind) {
    case undefined:
      return null;
    case 'too_many':
      return `Too many ${noun}: ${entries.length} (at most ${MAX_ENTRIES}). Nothing was saved.`;
    case 'too_long':
      return `"${entries[issue.index]?.slice(0, 40)}…" is longer than ${MAX_ENTRY_LENGTH} characters. Nothing was saved.`;
    case 'not_an_id':
      return `"${entries[issue.index]}" is not a model id. Nothing was saved.`;
  }
}

export type ModelPolicyWriteValue = { message: string };

function unknownAgent(raw: unknown) {
  return actionFail('invalid_input', `Unknown agent "${String(raw ?? '')}".`);
}

/**
 * Set or clear one model's tier override (empty `tier` clears it). The stored
 * `tierOverrides` JSON is merged, never replaced.
 */
export async function setModelTierOverride(
  ctx: ActionCtx,
  input: { agentType: string; model: string; tier: string },
): Promise<ActionOutcome<ModelPolicyWriteValue>> {
  const agentType = parseAgentType(input.agentType);
  if (!agentType) {
    return unknownAgent(input.agentType);
  }
  const model = input.model.trim();
  if (!model) {
    return actionFail('invalid_input', 'Missing model.');
  }
  if (model.length > MAX_ENTRY_LENGTH) {
    return actionFail(
      'invalid_input',
      `Model id is too long (max ${MAX_ENTRY_LENGTH} characters).`,
    );
  }
  const rawTier = input.tier.trim();
  if (rawTier !== '' && !isModelTier(rawTier)) {
    return actionFail(
      'invalid_input',
      `"${rawTier}" is not a model tier — expected one of ${MODEL_TIERS.join(', ')}.`,
    );
  }

  return adminWrite(ctx, async (tx) => {
    const existing = await tx.modelPolicy.findUnique({
      select: { tierOverrides: true },
      where: { agentType },
    });
    const overrides = parseTierOverrides(existing?.tierOverrides);
    const previous = overrides[model];
    if (rawTier === '') {
      delete overrides[model];
    } else {
      overrides[model] = rawTier as ModelTier;
    }
    await tx.modelPolicy.upsert({
      create: {
        agentType,
        allowedModels: [],
        cheapCategories: [],
        tierOverrides: overrides,
        updatedByUserId: ctx.actor.userId,
      },
      update: { tierOverrides: overrides, updatedByUserId: ctx.actor.userId },
      where: { agentType },
    });
    const label = agentDisplayName(agentType);
    await auditAdmin(
      tx,
      ctx,
      'MODEL_POLICY_CHANGED',
      rawTier === ''
        ? `Cleared tier override for ${label} model "${model}" (was ${previous ?? 'none'}; revert to price-derived tier)`
        : `Set ${label} model "${model}" to the ${rawTier} tier (was ${previous ?? 'price-derived'})`,
    );
    return {
      message:
        rawTier === '' ? `Override cleared for ${model}.` : `${model} set to ${rawTier} tier.`,
    };
  });
}

/**
 * Replace one agent's allow-list. An empty list means *no allow-list* (every
 * model allowed), never "deny everything"; see `isModelAllowed`.
 */
export async function setAllowedModels(
  ctx: ActionCtx,
  input: { agentType: string; models: string | readonly string[] },
): Promise<ActionOutcome<ModelPolicyWriteValue>> {
  const agentType = parseAgentType(input.agentType);
  if (!agentType) {
    return unknownAgent(input.agentType);
  }
  const allowedModels = parseModelList(input.models);
  const problem = listProblem(allowedModels, 'models');
  if (problem) {
    return actionFail('invalid_input', problem);
  }
  return adminWrite(ctx, async (tx) => {
    const before = await tx.modelPolicy.findUnique({
      select: { allowedModels: true },
      where: { agentType },
    });
    await tx.modelPolicy.upsert({
      create: {
        agentType,
        allowedModels,
        cheapCategories: [],
        updatedByUserId: ctx.actor.userId,
      },
      update: { allowedModels, updatedByUserId: ctx.actor.userId },
      where: { agentType },
    });
    const label = agentDisplayName(agentType);
    const was = `${before?.allowedModels.length ?? 0} model(s) before`;
    await auditAdmin(
      tx,
      ctx,
      'MODEL_POLICY_CHANGED',
      allowedModels.length === 0
        ? `Cleared the ${label} allow-list (every model allowed; ${was})`
        : `Set the ${label} allow-list to ${allowedModels.length} model(s): ${summarizeList(allowedModels)} (${was})`,
    );
    return {
      message:
        allowedModels.length === 0
          ? 'Allow-list cleared — every model is allowed.'
          : `Allow-list set to ${allowedModels.length} model(s).`,
    };
  });
}

/**
 * Replace one agent's cheap-work tool categories. An empty list falls back to
 * `DEFAULT_CHEAP_CATEGORIES` at resolve time rather than meaning "nothing is cheap".
 */
export async function setCheapCategories(
  ctx: ActionCtx,
  input: { agentType: string; categories: string | readonly string[] },
): Promise<ActionOutcome<ModelPolicyWriteValue>> {
  const agentType = parseAgentType(input.agentType);
  if (!agentType) {
    return unknownAgent(input.agentType);
  }
  const cheapCategories = parseModelList(input.categories);
  const unknown = cheapCategories.find((c) => !(TOOL_CATEGORIES as readonly string[]).includes(c));
  const problem =
    listProblem(cheapCategories, 'categories') ??
    (unknown
      ? `"${unknown}" is not a tool category. Use: ${TOOL_CATEGORIES.join(', ')}. Nothing was saved.`
      : null);
  if (problem) {
    return actionFail('invalid_input', problem);
  }
  return adminWrite(ctx, async (tx) => {
    const before = await tx.modelPolicy.findUnique({
      select: { cheapCategories: true },
      where: { agentType },
    });
    await tx.modelPolicy.upsert({
      create: {
        agentType,
        allowedModels: [],
        cheapCategories,
        updatedByUserId: ctx.actor.userId,
      },
      update: { cheapCategories, updatedByUserId: ctx.actor.userId },
      where: { agentType },
    });
    const label = agentDisplayName(agentType);
    const fallback = DEFAULT_CHEAP_CATEGORIES.join(', ');
    const was = `was: ${summarizeList(before?.cheapCategories ?? []) || 'default'}`;
    await auditAdmin(
      tx,
      ctx,
      'MODEL_POLICY_CHANGED',
      cheapCategories.length === 0
        ? `Cleared the ${label} cheap-work categories (fall back to ${fallback}; ${was})`
        : `Set the ${label} cheap-work categories to ${summarizeList(cheapCategories)} (${was})`,
    );
    return {
      message:
        cheapCategories.length === 0
          ? `Cheap categories cleared — falling back to ${fallback}.`
          : `Cheap categories set to ${cheapCategories.join(', ')}.`,
    };
  });
}
