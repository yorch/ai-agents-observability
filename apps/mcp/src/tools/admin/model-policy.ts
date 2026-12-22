import {
  MAX_ENTRIES,
  MAX_ENTRY_LENGTH,
  modelListIssue,
  parseAgentType,
  parseModelList,
  setAllowedModels,
  setCheapCategories,
  setModelTierOverride,
} from '@ai-agents-observability/actions';
import { loadModelPrices } from '@ai-agents-observability/queries/price-source';
import {
  adminSetModelPolicy,
  type ModelTier,
  parseTierOverrides,
} from '@ai-agents-observability/schemas';
import type { z } from 'zod';

import {
  type DiffEntry,
  defineTool,
  hashBeforeImage,
  McpToolError,
  type RegisteredTool,
  type ToolCtx,
  unwrapAction,
} from '../registry';
import { applied, entry, listText, text } from './shared';

async function loadPolicy(ctx: ToolCtx, agentType: string) {
  const agent = parseAgentType(agentType);
  if (!agent) {
    throw new McpToolError(
      'invalid_input',
      'This agent has no model policy. Use an agent listed in the model_policy section of admin_get_settings.',
    );
  }
  const row = await ctx.db.modelPolicy.findUnique({ where: { agentType: agent } });
  return {
    agent,
    state: {
      agentType: agent,
      allowedModels: row?.allowedModels ?? [],
      cheapCategories: row?.cheapCategories ?? [],
      tierOverrides: parseTierOverrides(row?.tierOverrides),
    },
  };
}

type Change =
  | { kind: 'allowed_models'; models: string[] }
  | { kind: 'cheap_categories'; categories: string[] }
  | { kind: 'tier_override'; model: string; tier: ModelTier | null };

const badInput = (message: string) => new McpToolError('invalid_input', message);

/**
 * The change as it will be stored, or the error the write would end in, so that a preview never
 * promises something that cannot be applied. Entries are named by position, not repeated.
 */
function readChange(input: z.infer<typeof adminSetModelPolicy.input>): Change {
  switch (input.kind) {
    case 'allowed_models': {
      const models = parseModelList(input.models);
      const issue = modelListIssue(models, { ids: true });
      if (issue?.kind === 'too_many') {
        throw badInput(`models: at most ${MAX_ENTRIES} models. Send a shorter list.`);
      }
      if (issue) {
        throw badInput(
          issue.kind === 'too_long'
            ? `models: entry ${issue.index + 1} is longer than ${MAX_ENTRY_LENGTH} characters.`
            : `models: entry ${issue.index + 1} is not a model id. Ids have no spaces; take them from the price_tables section of admin_get_settings.`,
        );
      }
      return { kind: input.kind, models };
    }
    case 'cheap_categories':
      return { categories: parseModelList(input.categories), kind: input.kind };
    case 'tier_override': {
      const model = (input.model ?? '').trim();
      if (model === '' || model.length > MAX_ENTRY_LENGTH) {
        throw badInput(`model: must be a model id of 1 to ${MAX_ENTRY_LENGTH} characters.`);
      }
      return { kind: input.kind, model, tier: input.tier ?? null };
    }
  }
}

/**
 * The models no price table lists. A model may be set before it is priced, so this is a warning
 * in the preview and not an error. Without a price table there is nothing to compare with.
 */
async function unknownModels(agent: string, models: readonly string[]): Promise<string[]> {
  const prices = models.length > 0 ? await loadModelPrices(agent.toLowerCase()) : null;
  return prices && Object.keys(prices).length > 0
    ? models.filter((m) => !Object.hasOwn(prices, m))
    : [];
}

const built = defineTool(
  adminSetModelPolicy,
  async (ctx, input) => {
    const actionCtx = ctx.actionCtx();
    const agentType = input.agent_type;
    const change = readChange(input);
    switch (change.kind) {
      case 'tier_override':
        unwrapAction(
          await setModelTierOverride(actionCtx, {
            agentType,
            model: change.model,
            tier: change.tier ?? '',
          }),
        );
        break;
      case 'allowed_models':
        unwrapAction(await setAllowedModels(actionCtx, { agentType, models: change.models }));
        break;
      case 'cheap_categories':
        unwrapAction(
          await setCheapCategories(actionCtx, { agentType, categories: change.categories }),
        );
        break;
    }
    return applied(ctx, { agent_type: agentType });
  },
  {
    async beforeImage(ctx, input) {
      return hashBeforeImage((await loadPolicy(ctx, input.agent_type)).state);
    },
    async preview(ctx, input) {
      const { agent, state } = await loadPolicy(ctx, input.agent_type);
      const change = readChange(input);
      const beforeHash = await hashBeforeImage(state);
      const common = { beforeHash, targets: [agent] };
      const withWarning = async (models: string[], diff: DiffEntry[], what: string) => {
        const unknown = await unknownModels(agent, models);
        return {
          ...common,
          diff:
            unknown.length > 0
              ? [...diff, entry('not_in_price_table', null, listText(unknown))]
              : diff,
          will_change:
            unknown.length > 0
              ? `${what}. Some model ids are not in the price table: check the spelling`
              : what,
        };
      };
      switch (change.kind) {
        case 'tier_override':
          return withWarning(
            [change.model],
            [
              entry('model', text(change.model), text(change.model)),
              entry(
                'tier_override',
                text(state.tierOverrides[change.model] ?? null),
                text(change.tier),
              ),
            ],
            'Set or clear the tier override for one model',
          );
        case 'allowed_models':
          return withWarning(
            change.models,
            [
              entry('allowed_models', listText(state.allowedModels), listText(change.models)),
              entry('allowed_count', state.allowedModels.length, change.models.length),
            ],
            'Replace the allowed-model list for this agent',
          );
        case 'cheap_categories':
          return {
            ...common,
            diff: [
              entry(
                'cheap_categories',
                listText(state.cheapCategories),
                listText(change.categories),
              ),
              entry('category_count', state.cheapCategories.length, change.categories.length),
            ],
            will_change: 'Replace the cheap tool categories for this agent',
          };
      }
    },
  },
);

export const modelPolicyTools: readonly RegisteredTool[] = [built];
