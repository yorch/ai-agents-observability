import {
  parseAgentType,
  parseModelList,
  setAllowedModels,
  setCheapCategories,
  setModelTierOverride,
} from '@ai-agents-observability/actions';
import { adminSetModelPolicy, parseTierOverrides } from '@ai-agents-observability/schemas';

import {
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
    throw new McpToolError('invalid_input', 'This agent has no model policy.');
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

/**
 * `defineTool` checks for a `confirm` input by reading `input.shape`, which a discriminated
 * union (this catalogue entry) does not have. Every branch of the union spreads
 * `confirmFields`, so the check is satisfied by construction; it is shown a stand-in input
 * here and the registered tool keeps the real catalogue entry (the registry requires the
 * catalogue entry by identity).
 */
const definitionMeta = {
  ...adminSetModelPolicy,
  input: { shape: { confirm: true } } as unknown as typeof adminSetModelPolicy.input,
};

const built = defineTool(
  definitionMeta,
  async (ctx, input) => {
    const actionCtx = ctx.actionCtx();
    switch (input.kind) {
      case 'tier_override':
        unwrapAction(
          await setModelTierOverride(actionCtx, {
            agentType: input.agent_type,
            model: input.model,
            tier: input.tier ?? '',
          }),
        );
        break;
      case 'allowed_models':
        unwrapAction(
          await setAllowedModels(actionCtx, { agentType: input.agent_type, models: input.models }),
        );
        break;
      case 'cheap_categories':
        unwrapAction(
          await setCheapCategories(actionCtx, {
            agentType: input.agent_type,
            categories: input.categories,
          }),
        );
        break;
    }
    return applied(ctx, { agent_type: input.agent_type });
  },
  {
    async beforeImage(ctx, input) {
      return hashBeforeImage((await loadPolicy(ctx, input.agent_type)).state);
    },
    async preview(ctx, input) {
      const { agent, state } = await loadPolicy(ctx, input.agent_type);
      const beforeHash = await hashBeforeImage(state);
      const common = { beforeHash, targets: [agent] };
      switch (input.kind) {
        case 'tier_override':
          return {
            ...common,
            diff: [
              entry('model', text(input.model), text(input.model)),
              entry(
                'tier_override',
                text(state.tierOverrides[input.model] ?? null),
                text(input.tier),
              ),
            ],
            will_change: 'Set or clear the tier override for one model',
          };
        case 'allowed_models': {
          const next = parseModelList(input.models);
          return {
            ...common,
            diff: [
              entry('allowed_models', listText(state.allowedModels), listText(next)),
              entry('allowed_count', state.allowedModels.length, next.length),
            ],
            will_change: 'Replace the allowed-model list for this agent',
          };
        }
        case 'cheap_categories': {
          const next = parseModelList(input.categories);
          return {
            ...common,
            diff: [
              entry('cheap_categories', listText(state.cheapCategories), listText(next)),
              entry('category_count', state.cheapCategories.length, next.length),
            ],
            will_change: 'Replace the cheap tool categories for this agent',
          };
        }
      }
    },
  },
);

const setPolicy: RegisteredTool = {
  ...built,
  meta: adminSetModelPolicy as unknown as RegisteredTool['meta'],
};

export const modelPolicyTools: readonly RegisteredTool[] = [setPolicy];
