import type { PrismaClient } from '@ai-agents-observability/db';
import { auditUserRefs } from '@ai-agents-observability/schemas';

/** The fields `personLabel` picks a name from. */
export type AuditPerson = {
  displayName: string | null;
  email: string | null;
  githubLogin: string | null;
};
export const AUDIT_PERSON = { displayName: true, email: true, githubLogin: true } as const;

type NamedRow = {
  context: { channel: string; clientId: string | null } | null;
  justification: string | null;
};

const unique = (values: (string | null | undefined)[]) => [
  ...new Set(values.filter((v): v is string => Boolean(v))),
];

/**
 * The names behind the ids in a page of audit rows: the people their text mentions, and the MCP
 * client each one came through. An erased account is missing from `people`. A client that was
 * removed after long disuse keeps the start of its id, to tell two of them apart.
 */
export async function auditNames(
  db: Pick<PrismaClient, 'oAuthClient' | 'user'>,
  rows: readonly NamedRow[],
): Promise<{ people: Map<string, AuditPerson>; viaOf: (row: NamedRow) => string | null }> {
  const [clients, people] = await Promise.all([
    db.oAuthClient.findMany({
      select: { clientName: true, id: true },
      where: { id: { in: unique(rows.map((r) => r.context?.clientId)) } },
    }),
    db.user.findMany({
      select: { ...AUDIT_PERSON, id: true },
      where: { id: { in: unique(rows.flatMap((r) => auditUserRefs(r.justification ?? ''))) } },
    }),
  ]);
  const clientName = new Map(clients.map((c) => [c.id, c.clientName]));
  return {
    people: new Map(people.map(({ id, ...person }) => [id, person])),
    viaOf: ({ context }) =>
      context?.channel === 'MCP' && context.clientId
        ? (clientName.get(context.clientId) ?? `a removed client (${context.clientId.slice(0, 8)})`)
        : null,
  };
}
