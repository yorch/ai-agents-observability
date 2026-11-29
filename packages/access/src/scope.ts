import type { Scope } from '@ai-agents-observability/schemas';
import type { Denied, Principal } from './principal';

/**
 * `insufficient_scope` when an mcp principal lacks any of `need`; `null` when
 * allowed. The web channel is not scope-limited (the cookie session is the user).
 */
export function requireScope(p: Principal, need: readonly Scope[]): Denied | null {
  if (p.channel.kind === 'web') {
    return null;
  }
  const have = p.channel.scopes;
  return need.every((s) => have.has(s)) ? null : 'insufficient_scope';
}
