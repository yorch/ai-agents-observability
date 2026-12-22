import type { OwnAuditEntry } from '@ai-agents-observability/queries/me-read-queries';
import { auditUserRef } from '@ai-agents-observability/schemas';
import { describe, expect, it } from 'vitest';

import { AUDIT_LABELS, describeAudit, ownAuditActionOption } from '../src/lib/audit-view';

const ME = '00000000-0000-4000-8000-000000000001';
const INES = '00000000-0000-4000-8000-000000000002';
const SESSION = '0190a1b2-0000-7000-8000-00000000000a';
const ines = { displayName: 'Ines', email: 'ines@example.com', githubLogin: null };
const people = new Map([[INES, ines]]);

const row = (over: Partial<OwnAuditEntry>): OwnAuditEntry => ({
  action: 'VIEW_SESSION',
  actor: ines,
  actorUserId: INES,
  id: '1',
  justification: null,
  ownSession: false,
  target: null,
  targetSessionId: null,
  targetUserId: ME,
  ts: new Date('2026-01-01T00:00:00Z'),
  via: null,
  ...over,
});
const view = (over: Partial<OwnAuditEntry>) => describeAudit(row(over), ME, people);

it('names a filter after everything its rows say', () => {
  const own = { actorUserId: ME, ownSession: true, targetSessionId: SESSION };
  expect(ownAuditActionOption('GRANT_REQUESTED').toLowerCase()).toContain(
    view({ ...own, action: 'GRANT_REQUESTED' }).what,
  );
  expect(ownAuditActionOption('GRANT_APPROVED').toLowerCase()).toContain(
    view({ ...own, action: 'GRANT_APPROVED' }).what,
  );
  expect(ownAuditActionOption('GRANT_APPROVED').toLowerCase()).toContain(
    view({ action: 'GRANT_APPROVED' }).what,
  );
  expect(ownAuditActionOption('GRANT_REVOKED')).toContain('stopped sharing');
  expect(ownAuditActionOption('VIEW_TRANSCRIPT')).toBe('Read a transcript');
});

describe('describeAudit', () => {
  it('names an actor who has no GitHub login, and the client they used', () => {
    expect(view({ via: 'Desk agent' })).toMatchObject({ via: 'Desk agent', who: 'Ines' });
    expect(view({ actor: null, actorUserId: null }).who).toBe('System');
  });

  it('tells the owner what they shared, with whom, and links the session', () => {
    const own = { ownSession: true, target: ines, targetSessionId: SESSION, targetUserId: INES };
    const mine = { ...own, actorUserId: ME };
    expect(view({ ...mine, action: 'GRANT_APPROVED' })).toMatchObject({
      about: { href: `/me/sessions/${SESSION}`, text: 'Your session 0190a1b2, with Ines' },
      what: 'shared a session',
      who: 'You',
    });
    expect(view({ ...mine, action: 'GRANT_REVOKED' }).what).toBe('stopped sharing a session');
    // The recipient reads it on the page they can open.
    expect(view({ action: 'GRANT_APPROVED', targetSessionId: SESSION })).toMatchObject({
      about: { href: `/org/sessions/${SESSION}` },
      what: 'shared a session with you',
    });
  });

  it('calls an administrator’s grant access, not a share, and names who got it', () => {
    const grant = {
      action: 'GRANT_APPROVED' as const,
      justification: `Approved access for ${auditUserRef(INES)}, expires 2026-01-03T10:00:00.000Z`,
    };
    expect(view(grant)).toMatchObject({
      about: { href: null, text: 'All your sessions' },
      details: 'Approved access for Ines, expires Jan 3, 2026, 10:00 UTC',
      what: 'gave access',
    });
    expect(describeAudit(row(grant), ME, new Map()).details).toContain('a deleted account');
    expect(
      view({ action: 'GRANT_REVOKED', justification: 'Declined the access request of x' }).what,
    ).toBe('declined a request');
  });

  it('puts stored codes and JSON into words', () => {
    const before = { allowJudgeAnalysis: false, shareMetadataWithTeam: true };
    const after = { ...before, shareMetadataWithTeam: false };
    expect(
      view({ action: 'PRIVACY_POLICY_CHANGED', justification: JSON.stringify({ after, before }) })
        .details,
    ).toBe('Share metadata with team: off');
    expect(view({ action: 'MCP_TOKEN_REVOKED', justification: 'user_revoked' }).details).toBeNull();
    // No label is a raw enum name.
    expect(Object.values(AUDIT_LABELS).filter((l) => /[A-Z]{3,}_/.test(l))).toEqual([]);
  });
});
