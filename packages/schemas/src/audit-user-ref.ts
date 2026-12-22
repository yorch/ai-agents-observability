// How a system-written `audit_log.justification` names a person: by id, never by email or login.
// The reader swaps in a label, so an erased account leaves no personal data behind in other
// people's rows.
const USER_REF = /user:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/g;

export function auditUserRef(userId: string): string {
  return `user:${userId}`;
}

/** The user ids a justification mentions. */
export function auditUserRefs(text: string): string[] {
  return [...text.matchAll(USER_REF)].map((m) => m[1] as string);
}

/** `text` with every mention replaced by `labelOf(id)`. */
export function resolveAuditUserRefs(text: string, labelOf: (userId: string) => string): string {
  return text.replace(USER_REF, (_ref, id: string) => labelOf(id));
}
