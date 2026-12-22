// The scope rule is defined once in packages/schemas, because packages/queries needs
// it too and neither package may import the other (DESIGN 3.1).
export { type GrantScope, type GrantTarget, grantCovers } from '@ai-agents-observability/schemas';
