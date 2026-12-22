import { personLabel } from '@ai-agents-observability/access';
import type { AuditAction } from '@ai-agents-observability/db';
import type { AuditPerson, OwnAuditEntry } from '@ai-agents-observability/queries/me-read-queries';
import type { AdminAuditEntry } from '@ai-agents-observability/queries/page-queries/admin-ops';
import { resolveAuditUserRefs } from '@ai-agents-observability/schemas';

import { PRIVACY_LABELS } from '@/components/me/privacy-labels';
import { fmtDateTime } from './fmt';

/**
 * What each audit action is called after the name of whoever did it. A `Record` over the enum, so
 * an action added to the schema does not compile until it has a label.
 */
export const AUDIT_LABELS: Record<AuditAction, string> = {
  ADMIN_IMPERSONATE: 'acted as another user',
  ADMIN_JOB_CONFIG_CHANGED: 'changed a job schedule',
  ADMIN_JOB_TRIGGERED: 'ran a job',
  ALERT_ACKNOWLEDGED: 'acknowledged an alert',
  ALERT_CHANNEL_CHANGED: 'changed an alert channel',
  ALERT_RULE_CHANGED: 'changed an alert rule',
  ALERT_SILENCED: 'silenced an alert',
  DELETE_REQUEST: 'changed a data deletion request',
  EXPORT_ORG: 'exported organization data',
  EXPORT_TEAM: 'exported team data',
  GRANT_APPROVED: 'gave access',
  GRANT_DENIED: 'was refused an approval',
  GRANT_REQUESTED: 'asked for access',
  GRANT_REVOKED: 'ended or declined access',
  HOOK_TOKEN_ISSUED: 'created a CLI token',
  HOOK_TOKEN_REVOKED: 'revoked a CLI token',
  JUDGE_READ_TRANSCRIPT: 'read a transcript to evaluate it',
  MCP_CONSENT_GRANTED: 'connected an agent client',
  MCP_STEPUP_APPROVED: 'approved a change an agent asked for',
  MCP_STEPUP_DENIED: 'refused a change an agent asked for',
  MCP_TOKEN_REFRESH_RACE: 'renewed an agent connection twice at once',
  MCP_TOKEN_REUSE_DETECTED: 'used an old agent token (connection ended)',
  MCP_TOKEN_REVOKED: 'disconnected an agent client',
  MODEL_POLICY_CHANGED: 'changed the model policy',
  PRIVACY_POLICY_CHANGED: 'changed privacy settings',
  PROFILE_UPDATED: 'updated the profile',
  RETENTION_OVERRIDE_CHANGED: 'changed how long transcripts are kept',
  ROLE_GRANT: 'changed a role',
  VIEW_SESSION: 'viewed session data',
  VIEW_TRANSCRIPT: 'read a transcript',
};

const capitalized = (label: string) => label.charAt(0).toUpperCase() + label.slice(1);

/** The label as a filter option. */
export function auditActionOption(action: AuditAction): string {
  return capitalized(AUDIT_LABELS[action]);
}

/** The actions whose rows {@link describeAudit} words in more than one way: all of them. */
const OWN_LABELS: Partial<Record<AuditAction, string>> = {
  DELETE_REQUEST: 'asked for or cancelled the data deletion',
  GRANT_APPROVED: 'gave access or shared a session',
  GRANT_REQUESTED: 'asked for access or looked up who to share with',
  GRANT_REVOKED: 'ended access, declined a request or stopped sharing',
};

/** The filter option on a person's own audit page. */
export function ownAuditActionOption(action: AuditAction): string {
  return capitalized(OWN_LABELS[action] ?? AUDIT_LABELS[action]);
}

export function isAuditAction(value: string | undefined): value is AuditAction {
  return value !== undefined && Object.hasOwn(AUDIT_LABELS, value);
}

export type AuditView = {
  about: { href: string | null; text: string };
  details: string | null;
  via: string | null;
  what: string;
  who: string;
};

const DELETED = 'a deleted account';
const ISO = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g;
/** Actions whose stored text is an internal code; the label already says it. */
const CODE_ONLY = new Set<AuditAction>([
  'MCP_TOKEN_REFRESH_RACE',
  'MCP_TOKEN_REUSE_DETECTED',
  'MCP_TOKEN_REVOKED',
]);

/** "Share transcripts with org: on", from the before/after image the action stores. */
function privacyDetails(raw: string): string {
  try {
    const { after, before } = JSON.parse(raw) as Record<
      'after' | 'before',
      Record<string, boolean>
    >;
    return Object.entries(PRIVACY_LABELS)
      .filter(([key]) => before[key] !== after[key])
      .map(([key, label]) => `${label}: ${after[key] ? 'on' : 'off'}`)
      .join('; ');
  } catch {
    return raw;
  }
}

function detailsOf(
  row: Pick<OwnAuditEntry, 'action' | 'justification'>,
  nameOf: (id: string) => string,
): string | null {
  const raw = row.justification;
  if (!raw || CODE_ONLY.has(row.action)) {
    return null;
  }
  switch (row.action) {
    case 'PRIVACY_POLICY_CHANGED':
      return privacyDetails(raw);
    case 'PROFILE_UPDATED':
      return raw.replaceAll('display_name', 'display name');
    case 'MCP_CONSENT_GRANTED':
      return `Permissions: ${raw.split(' ').join(', ')}`;
    case 'MCP_STEPUP_APPROVED':
    case 'MCP_STEPUP_DENIED':
      return `Tool: ${raw}`;
    default:
      return resolveAuditUserRefs(raw, nameOf).replace(
        ISO,
        (iso) => `${fmtDateTime(new Date(iso))} UTC`,
      );
  }
}

function whatOf(row: OwnAuditEntry, viewerId: string): string {
  const byViewer = row.actorUserId === viewerId;
  if (row.targetSessionId) {
    if (row.action === 'GRANT_APPROVED' && byViewer) {
      return 'shared a session';
    }
    if (row.action === 'GRANT_REVOKED' && byViewer) {
      return 'stopped sharing a session';
    }
    if (row.action === 'GRANT_APPROVED' && !row.ownSession) {
      return 'shared a session with you';
    }
    if (row.action === 'GRANT_REVOKED' && !row.ownSession) {
      return 'stopped sharing a session with you';
    }
    if (row.action === 'GRANT_REQUESTED' && byViewer) {
      return 'looked up who to share with';
    }
  }
  if (row.action === 'GRANT_REVOKED') {
    return row.justification?.startsWith('Declined') ? 'declined a request' : 'ended access';
  }
  if (row.action === 'DELETE_REQUEST') {
    return row.justification?.includes('cancelled')
      ? 'cancelled the data deletion'
      : 'asked for data deletion';
  }
  return AUDIT_LABELS[row.action];
}

function aboutOf(row: OwnAuditEntry, viewerId: string): AuditView['about'] {
  const { targetSessionId: id } = row;
  if (id) {
    const isGrant = row.action.startsWith('GRANT_');
    // An erased recipient leaves the row without a target.
    const erased = isGrant && row.targetUserId === null;
    const other = isGrant && row.target ? personLabel(row.target) : erased ? DELETED : null;
    return row.ownSession
      ? {
          href: `/me/sessions/${id}`,
          text: `Your session ${id.slice(0, 8)}${other ? `, with ${other}` : ''}`,
        }
      : { href: `/org/sessions/${id}`, text: `Session ${id.slice(0, 8)}` };
  }
  if (row.action === 'VIEW_SESSION') {
    return { href: null, text: 'Your session list' };
  }
  if (row.action.startsWith('GRANT_')) {
    return { href: null, text: 'All your sessions' };
  }
  return { href: null, text: row.targetUserId === viewerId ? 'Your account' : '—' };
}

function namer(people: ReadonlyMap<string, AuditPerson>): (id: string) => string {
  return (id) => {
    const person = people.get(id);
    return person ? personLabel(person) : DELETED;
  };
}

/** One row of the viewer's audit feed in words. */
export function describeAudit(
  row: OwnAuditEntry,
  viewerId: string,
  people: ReadonlyMap<string, AuditPerson>,
): AuditView {
  return {
    about: aboutOf(row, viewerId),
    details: detailsOf(row, namer(people)),
    via: row.via,
    what: whatOf(row, viewerId),
    who:
      row.actorUserId === viewerId
        ? 'You'
        : row.actor
          ? personLabel(row.actor)
          : row.action === 'JUDGE_READ_TRANSCRIPT'
            ? 'Automated evaluator'
            : 'System',
  };
}

/** Ids that alert rules and channels carry in front of their name: noise to a reader. */
const RECORD_ID = /\b(rule|channel) [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g;

function adminWhat(row: AdminAuditEntry): string {
  const text = row.justification ?? '';
  if (row.action === 'GRANT_REVOKED') {
    if (text.startsWith('Ended')) {
      return 'ended access';
    }
    if (text.startsWith('Declined')) {
      return 'declined a request';
    }
    if (text.startsWith('Closed')) {
      return 'closed a request';
    }
    if (row.targetSessionId && text === '') {
      return 'stopped sharing a session';
    }
  }
  if (row.action === 'GRANT_APPROVED' && text.startsWith('Shared for')) {
    return 'shared a session';
  }
  if (row.action === 'GRANT_REQUESTED' && text.startsWith('Looked up')) {
    return 'looked up who to share with';
  }
  return AUDIT_LABELS[row.action];
}

function adminAbout(row: AdminAuditEntry): string {
  // People connect and disconnect clients for themselves only.
  if (row.action.startsWith('MCP_')) {
    return '—';
  }
  // Without a target the person was erased. A request can also name an address or a session that
  // nobody has.
  const gone = !row.action.startsWith('GRANT_')
    ? row.action === 'ROLE_GRANT' && DELETED
    : !row.targetSessionId
      ? 'an account that does not exist'
      : row.action !== 'GRANT_REQUESTED' && DELETED;
  const person = row.target ? personLabel(row.target) : gone;
  return (
    [
      person,
      row.targetSessionId && `session ${row.targetSessionId.slice(0, 8)}`,
      row.targetTeam && `team ${row.targetTeam.name}`,
    ]
      .filter(Boolean)
      .join(', ') || '—'
  );
}

/** One row of the admin audit log in words. */
export function describeAdminAudit(
  row: AdminAuditEntry,
  people: ReadonlyMap<string, AuditPerson>,
): { about: string; details: string | null; via: string | null; what: string; who: string } {
  return {
    about: adminAbout(row),
    details: detailsOf(row, namer(people))?.replace(RECORD_ID, '$1') ?? null,
    via: row.via,
    what: adminWhat(row),
    who: row.actor
      ? personLabel(row.actor)
      : row.action === 'ADMIN_JOB_TRIGGERED'
        ? 'Ingest admin API'
        : 'System',
  };
}
