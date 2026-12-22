// The supported agents come from the registry every other surface uses. It is imported by
// path because the site has no workspace dependencies, and this file has no imports itself.
import { ADAPTER_AGENT_TYPES, AGENT_REGISTRY } from '../../../packages/schemas/src/agent-registry';

const NUMBER_WORDS = [
  'Zero',
  'One',
  'Two',
  'Three',
  'Four',
  'Five',
  'Six',
  'Seven',
  'Eight',
  'Nine',
];

/** Agents we ship a capture adapter for, as the product names them. */
export const AGENT_NAMES: string[] = ADAPTER_AGENT_TYPES.map((key) => AGENT_REGISTRY[key].label);

/** Their number, to open a sentence with: "Seven", or digits from ten up. */
export const AGENT_COUNT_WORD: string =
  NUMBER_WORDS[AGENT_NAMES.length] ?? String(AGENT_NAMES.length);
