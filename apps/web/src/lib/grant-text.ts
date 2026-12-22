/** `[@login] ` or `[email] `, as `requestGrant` puts it before the reason to say who was meant. */
const TARGET_PREFIX = /^\[(?:@[^\]\s]+|[^\]\s@]+@[^\]\s]+)\] /;

/** A request's reason alone, for the person whose data it is about. */
export function grantReason(justification: string): string {
  return justification.replace(TARGET_PREFIX, '');
}
