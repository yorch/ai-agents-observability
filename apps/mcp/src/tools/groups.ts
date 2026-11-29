import type { RegisteredTool } from '../server/types';

/**
 * The tool groups `registerAllTools()` loads, lazily and in this order.
 *
 * Each group module exports `tools: readonly RegisteredTool[]` built with `defineTool`
 * from `./registry`. The tool tasks add ONE entry each (uncomment your line):
 *
 *   M20  () => import('./me/read'),
 *   M21  () => import('./team'),   () => import('./org'),
 *   M22  () => import('./me/write'),   () => import('./grants'),
 *   M23  () => import('./admin'),
 *
 * Literal import specifiers on purpose: `bun build` bundles them; a computed specifier
 * would silently drop the group from `dist/`.
 */
export type ToolGroupModule = { tools: readonly RegisteredTool[] };

export const TOOL_GROUPS: ReadonlyArray<() => Promise<ToolGroupModule>> = [
  // M20: () => import('./me/read'),
  // M21: () => import('./team'),
  // M21: () => import('./org'),
  // M22: () => import('./me/write'),
  // M22: () => import('./grants'),
  // M23: () => import('./admin'),
];
