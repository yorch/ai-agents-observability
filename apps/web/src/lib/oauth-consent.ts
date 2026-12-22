// Web-side helpers for the OAuth consent screen, the step-up approval page and the
// connections page (docs/mcp/DESIGN.md 1.5, 4.3; REVIEW F4, F5, F7, F21).
//
// Everything here is framework-free (no `next/*`, no `process.env`) so the rules
// that matter are unit-testable: which scopes a role may be offered, whether a
// POST is same-origin, how an untrusted approval summary is flattened for display,
// and that a redirect leaving the app still points at the registered client.

import { canRequestGrants, isOrgAdmin, LEAD_ROLES } from '@ai-agents-observability/access';
import type { OrgRole, PrismaClient } from '@ai-agents-observability/db';
import {
  boundIp,
  boundUserAgent,
  classifyRedirect,
  constantTimeEqual,
  evaluateRememberedConsent,
  getRememberedConsent,
  type PendingRequest,
  redirectDisplayHost,
  sanitizeClientName,
} from '@ai-agents-observability/oauth';
import { isStepUpScope, isUuid, SCOPES, type Scope } from '@ai-agents-observability/schemas';
import { publicAppOrigin } from './oauth-origin';

// ── Headers ──────────────────────────────────────────────────────────────────

// Owned by src/proxy.ts (which must not import this module's heavy graph).
export { OAUTH_SECURITY_HEADERS, withOAuthHeaders } from '../proxy';

// ── Identifiers ──────────────────────────────────────────────────────────────

/** An authorization request id: 256 random bits as base64url (43 chars), never a uuid. */
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{43}$/;

export function isRequestId(v: unknown): v is string {
  return typeof v === 'string' && REQUEST_ID_RE.test(v);
}

export { isUuid };

/** Same-app path of the consent page for a request id; null when the id is malformed. */
export function consentPath(requestId: unknown, error?: ConsentErrorCode): string | null {
  if (!isRequestId(requestId)) {
    return null;
  }
  const q = new URLSearchParams({ request: requestId });
  if (error) {
    q.set('error', error);
  }
  return `/oauth/consent?${q.toString()}`;
}

/** Same-app path of the approval page for a confirmation id; null when malformed. */
export function approvalPath(confirmationId: unknown, error?: ApprovalErrorCode): string | null {
  if (!isUuid(confirmationId)) {
    return null;
  }
  const q = new URLSearchParams({ c: confirmationId });
  if (error) {
    q.set('error', error);
  }
  return `/oauth/approve?${q.toString()}`;
}

// ── Error codes shown on the pages (fixed set; never echoes input) ───────────

export const CONSENT_ERRORS = {
  invalid_request:
    'This request could not be verified. Start the connection again from your agent.',
  invalid_scope: 'The permissions you selected are no longer available. Review them and try again.',
  no_scope: 'Tick at least one permission to approve, or choose Deny.',
  not_active: 'Your account is not active.',
} as const;
export type ConsentErrorCode = keyof typeof CONSENT_ERRORS;

export function parseConsentError(v: unknown): ConsentErrorCode | null {
  return typeof v === 'string' && Object.hasOwn(CONSENT_ERRORS, v) ? (v as ConsentErrorCode) : null;
}

export const APPROVAL_ERRORS = {
  incomplete:
    'This change could not be shown in full, so it was not approved. Ask your agent for a smaller change.',
  invalid_request: 'This approval could not be verified. Ask your agent for a new link.',
} as const;
export type ApprovalErrorCode = keyof typeof APPROVAL_ERRORS;

export function parseApprovalError(v: unknown): ApprovalErrorCode | null {
  return typeof v === 'string' && Object.hasOwn(APPROVAL_ERRORS, v)
    ? (v as ApprovalErrorCode)
    : null;
}

// ── CSRF: Origin check ───────────────────────────────────────────────────────

/**
 * Same-origin check for the native-form POST routes. A server action gets this for
 * free; a route handler does not (DESIGN 1.5, F13). Strict: a missing `Origin` is
 * a refusal (every browser sends it on a cross-site or same-site form POST), and
 * `Sec-Fetch-Site`, when present, must say `same-origin`.
 */
export function isSameOriginPost(headers: Pick<Headers, 'get'>, expectedOrigin: string): boolean {
  const origin = headers.get('origin');
  if (!origin || origin === 'null' || origin !== expectedOrigin) {
    return false;
  }
  const site = headers.get('sec-fetch-site');
  return site === null || site === 'same-origin';
}

/**
 * Why a decision POST cannot be accepted, or null when it can. A server whose public
 * address is missing or not https cannot check the origin, which is for the operator to fix:
 * say that, instead of failing with an unexplained 500.
 */
export function refuseDecisionPost(
  req: Request,
  config: { appBaseUrl?: string | undefined; isProduction: boolean },
): { body: string; status: number } | null {
  let expected: string;
  try {
    expected = publicAppOrigin({
      appBaseUrl: config.appBaseUrl,
      isProduction: config.isProduction,
      requestUrl: req.url,
    });
  } catch {
    return {
      body: 'Nothing was approved or denied: this server is not set up for it. Ask your operator to set APP_BASE_URL to the https address you use for this app.',
      status: 503,
    };
  }
  return isSameOriginPost(req.headers, expected)
    ? null
    : {
        body: 'Cross-origin request refused. Nothing was approved or denied. Open the link from your agent again and decide on that page.',
        status: 403,
      };
}

// ── Scope tiers and the role filter ──────────────────────────────────────────

export type RoleFacts = {
  orgRole: OrgRole;
  /** Active LEAD/MAINTAINER of at least one team. */
  isTeamLead: boolean;
  /** Holds an active (approved, unexpired, unrevoked) access grant. */
  hasActiveGrant: boolean;
};

/**
 * The scopes a user's live role can EVER use (DESIGN 1.5). Scopes are an upper
 * bound and `ORG_ADMIN` implies none of them, so this only decides what is worth
 * offering: an unusable scope is not shown at all, and the decision route
 * re-runs this on the ticked set.
 */
export function grantableScopes(f: RoleFacts): Scope[] {
  const admin = isOrgAdmin(f.orgRole);
  const allowed = (s: Scope): boolean => {
    switch (s) {
      case 'me:read':
      case 'me:write':
      case 'me:privacy':
      case 'me:destructive':
        return true;
      case 'team:read':
        return admin || f.isTeamLead;
      // LEAD/MAINTAINER only: there is no admin bypass for member transcripts.
      case 'team:transcripts':
        return f.isTeamLead;
      case 'org:read':
        return f.orgRole !== 'MEMBER';
      // ORG_ADMIN, or anyone holding an active grant (a MEMBER with a grant must
      // be able to consent to it; F23).
      case 'org:sessions':
        return admin || f.hasActiveGrant;
      case 'grants:request':
        return canRequestGrants(f.orgRole);
      case 'admin:read':
      case 'admin:write':
      case 'admin:privilege':
        return admin;
    }
  };
  return SCOPES.filter(allowed);
}

type RoleDb = Pick<PrismaClient, 'teamMember' | 'accessGrant'>;

/** Live role facts for a user, read now (never from a cached token). */
export async function loadRoleFacts(
  db: RoleDb,
  user: { id: string; orgRole: OrgRole },
  now: Date = new Date(),
): Promise<RoleFacts> {
  const [lead, grant] = await Promise.all([
    db.teamMember.findFirst({
      select: { userId: true },
      where: { leftAt: null, roleInTeam: { in: [...LEAD_ROLES] }, userId: user.id },
    }),
    db.accessGrant.findFirst({
      select: { id: true },
      where: {
        expiresAt: { gt: now },
        grantedAt: { not: null },
        granteeUserId: user.id,
        revokedAt: null,
      },
    }),
  ]);
  return { hasActiveGrant: grant !== null, isTeamLead: lead !== null, orgRole: user.orgRole };
}

export async function loadGrantableScopes(
  db: RoleDb,
  user: { id: string; orgRole: OrgRole },
  now?: Date,
): Promise<Scope[]> {
  return grantableScopes(await loadRoleFacts(db, user, now));
}

export function splitByTier(scopes: readonly Scope[]): { tier1: Scope[]; tier2: Scope[] } {
  return {
    tier1: scopes.filter((s) => !isStepUpScope(s)),
    tier2: scopes.filter(isStepUpScope),
  };
}

export type ScopeSelection =
  | { ok: true; scopes: Scope[] }
  | { ok: false; error: 'no_scope' | 'invalid_scope' };

/**
 * Validate the scopes ticked on the form. The client-supplied list is trusted for
 * nothing but selection: every value must be a known scope that is BOTH in the
 * request and grantable by the live role, otherwise the whole submission is refused
 * (not silently trimmed), and an empty selection is its own error.
 */
export function selectScopes(
  submitted: readonly unknown[],
  requested: readonly Scope[],
  grantable: readonly Scope[],
): ScopeSelection {
  const req = new Set<Scope>(requested);
  const ok = new Set<Scope>(grantable);
  const picked = new Set<Scope>();
  for (const v of submitted) {
    if (typeof v !== 'string' || !(SCOPES as readonly string[]).includes(v)) {
      return { error: 'invalid_scope', ok: false };
    }
    const s = v as Scope;
    if (!req.has(s) || !ok.has(s)) {
      return { error: 'invalid_scope', ok: false };
    }
    picked.add(s);
  }
  if (picked.size === 0) {
    return { error: 'no_scope', ok: false };
  }
  return { ok: true, scopes: SCOPES.filter((s) => picked.has(s)) };
}

// ── Consent view ─────────────────────────────────────────────────────────────

export type ConsentView =
  /** Missing, expired, completed, or the client was disabled. */
  | { kind: 'unavailable' }
  | {
      kind: 'render';
      request: PendingRequest;
      /** Requested scopes the role can use, in `SCOPES` order. */
      offered: Scope[];
      /**
       * Subset of `offered` to pre-tick: scopes this user already granted this client at
       * this redirect. Empty for a client seen for the first time; never a step-up scope.
       */
      prechecked: Scope[];
      /** Scopes this user already granted this client at this redirect. */
      remembered: Scope[];
      /** How many requested scopes were withheld because the role cannot use them. */
      withheld: number;
    };

/**
 * Decide what the consent page shows for a pending request. Re-runs the role filter.
 * There is NO silent approval: a GET never changes state. A remembered consent
 * (same client and redirect, within its lifetime, not an https IP-literal) only
 * pre-ticks the scopes granted before; every authorization, however often repeated,
 * needs the POST click carrying the single-use nonce (REVIEW-oauth MAJOR-3). A client
 * the user never allowed gets nothing pre-ticked, so approving without reading grants
 * nothing. Tier 2 is never pre-ticked.
 */
export async function prepareConsent(
  db: PrismaClient,
  user: { id: string; orgRole: OrgRole },
  pending: PendingRequest | null,
  opts: { now?: Date } = {},
): Promise<ConsentView> {
  if (!pending) {
    return { kind: 'unavailable' };
  }
  const now = opts.now ?? new Date();
  const grantable = new Set(await loadGrantableScopes(db, user, now));
  const offered = pending.scopes.filter((s) => grantable.has(s));
  const withheld = pending.scopes.length - offered.length;
  const consent = await getRememberedConsent(db, user.id, pending.clientId, now);
  const { prefill } = evaluateRememberedConsent({
    consent,
    redirectUri: pending.redirectUri,
    requestedScopes: offered,
  });
  return {
    kind: 'render',
    offered,
    prechecked: prefill.filter((s) => !isStepUpScope(s)),
    remembered: prefill,
    request: pending,
    withheld,
  };
}

/**
 * Defence in depth for the redirect that leaves the app: the URL packages/oauth
 * built must still point at the registered client's scheme, host and path. It
 * cannot be anything else (the row's redirect_uri was exact-matched at authorize
 * time), but a bug elsewhere must not become an open redirect.
 */
export function redirectMatchesRegistered(redirectUrl: string, registeredUri: string): boolean {
  try {
    const a = new URL(redirectUrl);
    const b = new URL(registeredUri);
    return a.protocol === b.protocol && a.host === b.host && a.pathname === b.pathname;
  } catch {
    return false;
  }
}

// ── Step-up approval ─────────────────────────────────────────────────────────

const MAX_VALUE_CHARS = 40;
/** A redirect destination carries a host or URL whose discriminating part can sit anywhere. */
const MAX_REDIRECT_CHARS = 120;
/**
 * Limits of the approval page. They are above anything a tool produces (the largest is a
 * 20-grant approval), and a summary that exceeds one is NOT cut: it cannot be approved,
 * because an approver must see the whole change.
 */
const MAX_CHANGE_VALUE_CHARS = 2000;
const MAX_CHANGES = 200;
const MAX_TARGETS = 100;

// (property escapes: control, format/bidi, line and paragraph separators)
const DISPLAY_UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * Untrusted text for display: control and bidi-override characters removed. A value
 * over `max` characters keeps its HEAD and its TAIL with an ellipsis between, so the
 * end of an id or URL (often the part that tells two values apart) is never hidden.
 * React escapes it as text; it is never interpolated into prose (F19).
 */
export function quoteUntrusted(
  raw: unknown,
  max: number = MAX_VALUE_CHARS,
): { value: string; truncated: boolean } {
  const s = (typeof raw === 'string' ? raw : (JSON.stringify(raw) ?? '')).replace(
    DISPLAY_UNSAFE,
    ' ',
  );
  const chars = [...s];
  if (chars.length <= max) {
    return { truncated: false, value: s };
  }
  const tail = Math.floor(max / 3);
  const head = max - tail - 1;
  return {
    truncated: true,
    value: `${chars.slice(0, head).join('')}\u2026${chars.slice(chars.length - tail).join('')}`,
  };
}

/** A client-supplied name for display: same cleaning as registration, then quoted. */
export function displayClientName(raw: string | null | undefined): string {
  return quoteUntrusted(sanitizeClientName(raw ?? ''), 100).value || 'Unnamed application';
}

const REDIRECT_KIND_LABELS = {
  custom: 'a custom-scheme app (the code goes to whichever local app handles this scheme)',
  https: 'a web page',
  loopback: 'an app on this device (loopback)',
} as const;

/**
 * "Where you will be sent" for the consent page: the destination as registered
 * (verbatim for a custom scheme, host for web and loopback), cleaned and truncated
 * head+tail like every other untrusted value, plus which kind of destination it is.
 */
export function describeRedirect(uri: string): {
  kind: 'https' | 'loopback' | 'custom' | null;
  kindLabel: string;
  value: string;
  truncated: boolean;
} {
  const kind = classifyRedirect(uri);
  const q = quoteUntrusted(redirectDisplayHost(uri), MAX_REDIRECT_CHARS);
  return {
    kind,
    kindLabel: kind ? REDIRECT_KIND_LABELS[kind] : 'an unrecognised destination',
    truncated: q.truncated,
    value: q.value,
  };
}

/** One changed field; `null` means there is no value on that side. */
export type ApprovalChange = { field: string; before: string | null; after: string | null };

/** Changes that describe one thing (`grant 2 of 20: person`, `grant 2 of 20: id`, ...). */
export type ApprovalGroup = { label: string | null; changes: ApprovalChange[] };

/**
 * Group consecutive changes that share a `<thing>: <field>` prefix, so a page shows one block
 * per thing. Order is kept and no change is dropped; a field without a prefix stands alone.
 */
export function groupChanges(changes: readonly ApprovalChange[]): ApprovalGroup[] {
  const groups: ApprovalGroup[] = [];
  for (const c of changes) {
    const at = c.field.indexOf(': ');
    const label = at > 0 ? c.field.slice(0, at) : null;
    const change = at > 0 ? { ...c, field: c.field.slice(at + 2) } : c;
    const last = groups.at(-1);
    if (last && last.label === label) {
      last.changes.push(change);
    } else {
      groups.push({ changes: [change], label });
    }
  }
  return groups;
}

export type ApprovalView = {
  /** The tool's fixed sentence, or null when the summary has none. */
  willChange: string | null;
  changes: ApprovalChange[];
  /** Ids of the records the change touches. */
  targets: string[];
  /**
   * True only when every part of the stored summary is in this view, in full. Anything
   * unexpected, oversized or missing makes it false, and then the change must not be
   * approvable: the approver would be agreeing to something the page did not show.
   */
  complete: boolean;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Read the stored `summary` of a tier-2 confirmation (`{will_change, diff, targets, ...}`,
 * written by the MCP pipeline) for the fixed approval template. Recorded text arrives as
 * `{untrusted: true, value}` and is unwrapped here; React escapes it, and control and bidi
 * characters are removed, so a hostile value cannot change the layout.
 */
export function approvalView(summary: unknown): ApprovalView {
  const view: ApprovalView = { changes: [], complete: true, targets: [], willChange: null };
  const show = (raw: string): string => {
    const q = quoteUntrusted(raw, MAX_CHANGE_VALUE_CHARS);
    if (q.truncated) {
      view.complete = false;
    }
    return q.value;
  };
  const cell = (raw: unknown): string | null => {
    const v = isRecord(raw) && raw.untrusted === true ? raw.value : raw;
    if (v === null) {
      return null;
    }
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      return show(String(v));
    }
    view.complete = false;
    return '(not readable)';
  };

  const s = isRecord(summary) ? summary : {};
  if (typeof s.will_change === 'string' && s.will_change.trim() !== '') {
    view.willChange = show(s.will_change);
  } else {
    view.complete = false;
  }

  const diff = Array.isArray(s.diff) ? s.diff : [];
  if (diff.length === 0 || diff.length > MAX_CHANGES) {
    view.complete = false;
  }
  for (const d of diff.slice(0, MAX_CHANGES)) {
    if (!isRecord(d) || typeof d.field !== 'string') {
      view.complete = false;
      continue;
    }
    view.changes.push({ after: cell(d.after), before: cell(d.before), field: show(d.field) });
  }

  const targets = s.targets ?? [];
  if (!Array.isArray(targets) || targets.length > MAX_TARGETS) {
    view.complete = false;
  }
  for (const t of Array.isArray(targets) ? targets.slice(0, MAX_TARGETS) : []) {
    view.targets.push(cell(t) ?? '(not readable)');
  }
  return view;
}

export type ConfirmationStatus =
  | 'approved'
  | 'approval_expired'
  | 'denied'
  | 'consumed'
  | 'expired'
  | 'pending';

/** What an owner sees for their own confirmation that is no longer approvable. */
export function confirmationStatus(
  row: { approvedAt: Date | null; consumedAt: Date | null; expiresAt: Date },
  now: Date,
): ConfirmationStatus {
  const expired = row.expiresAt.getTime() <= now.getTime();
  if (row.approvedAt) {
    if (row.consumedAt) {
      return 'consumed';
    }
    return expired ? 'approval_expired' : 'approved';
  }
  if (row.consumedAt) {
    return 'denied';
  }
  return expired ? 'expired' : 'pending';
}

/**
 * Deny a tier-2 confirmation. packages/oauth only exposes approve, so denial is
 * expressed as consuming the row without approving it: `consumeConfirmation`
 * requires `consumed_at IS NULL`, so a denied row can never be used. Same guards as
 * approval (owner, tier 2, unexpired, unapproved, constant-time nonce); single use.
 *
 * A denial is a security signal (an agent, possibly prompt-injected, asked for a
 * sensitive write and the human refused), so the `MCP_STEPUP_DENIED` audit row is
 * written in the SAME transaction as the consume. If the audit insert fails the
 * transaction rolls back (the row stays pending and the error propagates: fail
 * closed). No row is written when any guard or the nonce check fails. The row
 * carries ids only: never the arguments, summary or nonce.
 */
export async function denyConfirmation(
  db: Pick<PrismaClient, 'oAuthConfirmation' | '$transaction'>,
  input: {
    id: string;
    userId: string;
    approvalNonce: string;
    now?: Date;
    /** Client IP (trusted-proxy aware) and user agent from the request; bounded here. */
    ip?: string | null;
    userAgent?: string | null;
  },
): Promise<boolean> {
  const now = input.now ?? new Date();
  if (!isUuid(input.id)) {
    return false;
  }
  const row = await db.oAuthConfirmation.findUnique({ where: { id: input.id } });
  if (
    !row ||
    row.userId !== input.userId ||
    row.tier !== 2 ||
    row.approvedAt ||
    row.consumedAt ||
    !row.approvalNonce ||
    row.expiresAt.getTime() <= now.getTime() ||
    !constantTimeEqual(row.approvalNonce, input.approvalNonce)
  ) {
    return false;
  }
  return db.$transaction(
    async (tx) => {
      const res = await tx.oAuthConfirmation.updateMany({
        data: { approvalNonce: null, consumedAt: now },
        where: {
          approvalNonce: row.approvalNonce,
          approvedAt: null,
          consumedAt: null,
          expiresAt: { gt: now },
          id: row.id,
          userId: input.userId,
        },
      });
      if (res.count !== 1) {
        return false;
      }
      // The SAME shape as the approve row (packages/oauth `approveConfirmation` via
      // `writeAudit`): context channel `MCP`, the client id, and the tool name in
      // `justification`. Neither row has a `toolName` or a `requestId` (the confirmation
      // id is not an audit request id). Both are therefore found by the same filters:
      // action prefix `MCP_STEPUP_`, channel `MCP`, client id, justification = tool.
      // Both also record the requesting browser's IP and user agent on `audit_log` itself
      // (`audit_log_context` has no such columns), bounded by the same helpers.
      await tx.auditLog.create({
        data: {
          action: 'MCP_STEPUP_DENIED',
          actorUserId: input.userId,
          context: { create: { channel: 'MCP', clientId: row.clientId } },
          ip: boundIp(input.ip),
          justification: row.tool,
          targetUserId: input.userId,
          userAgent: boundUserAgent(input.userAgent),
        },
      });
      return true;
    },
    { maxWait: 5_000, timeout: 10_000 },
  );
}

// ── Connections ──────────────────────────────────────────────────────────────

export type Connection = {
  clientId: string;
  clientName: string;
  scopes: Scope[];
  grantedAt: Date | null;
  lastUsedAt: Date | null;
  families: { familyId: string; issuedAt: Date; lastUsedAt: Date | null; scopes: Scope[] }[];
};

/** Group consents and live families per client for the Connections page. */
export function groupConnections(
  consents: { clientId: string; scope: string; grantedAt: Date }[],
  families: {
    familyId: string;
    clientId: string;
    scope: string;
    issuedAt: Date;
    lastUsedAt: Date | null;
  }[],
  clientNames: ReadonlyMap<string, string>,
  parse: (s: string) => Scope[],
): Connection[] {
  const byClient = new Map<string, Connection>();
  const get = (clientId: string): Connection => {
    let c = byClient.get(clientId);
    if (!c) {
      c = {
        clientId,
        clientName: displayClientName(clientNames.get(clientId) ?? 'Unknown client'),
        families: [],
        grantedAt: null,
        lastUsedAt: null,
        scopes: [],
      };
      byClient.set(clientId, c);
    }
    return c;
  };
  for (const c of consents) {
    const conn = get(c.clientId);
    conn.grantedAt = c.grantedAt;
    conn.scopes = parse(c.scope);
  }
  for (const f of families) {
    const conn = get(f.clientId);
    const scopes = parse(f.scope);
    conn.families.push({
      familyId: f.familyId,
      issuedAt: f.issuedAt,
      lastUsedAt: f.lastUsedAt,
      scopes,
    });
    conn.scopes = SCOPES.filter((s) => conn.scopes.includes(s) || scopes.includes(s));
    if (f.lastUsedAt && (!conn.lastUsedAt || f.lastUsedAt > conn.lastUsedAt)) {
      conn.lastUsedAt = f.lastUsedAt;
    }
  }
  return [...byClient.values()].sort(
    (a, b) =>
      (b.lastUsedAt ?? b.grantedAt ?? new Date(0)).getTime() -
      (a.lastUsedAt ?? a.grantedAt ?? new Date(0)).getTime(),
  );
}
