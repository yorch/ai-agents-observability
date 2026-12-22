import {
  type GrantTarget,
  resolveGrantTarget as resolveGrantTargetDomain,
} from '@ai-agents-observability/actions';
import { keyedUuid } from '@ai-agents-observability/auth';

/** The shared lookup, with a keyed id for nobody: the same on every request, as a real one is. */
export function resolveGrantTarget(
  ...[db, input]: [
    Parameters<typeof resolveGrantTargetDomain>[0],
    Parameters<typeof resolveGrantTargetDomain>[1],
  ]
): Promise<GrantTarget> {
  return resolveGrantTargetDomain(db, input, (kind, value) =>
    keyedUuid(`grant-target-${kind}`, value),
  );
}
