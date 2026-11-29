import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SCOPE,
  formatScopeString,
  isScope,
  parseScopeString,
  refreshAbsoluteSeconds,
  SCOPE_DESCRIPTIONS,
  SCOPE_TIER,
  SCOPES,
  STEP_UP_SCOPES,
} from './scopes';

describe('scopes', () => {
  it('defines the twelve scopes of design 1.6, each with a tier and a description', () => {
    expect([...SCOPES]).toEqual([
      'me:read',
      'me:write',
      'me:privacy',
      'me:destructive',
      'team:read',
      'team:transcripts',
      'org:read',
      'org:sessions',
      'grants:request',
      'admin:read',
      'admin:write',
      'admin:privilege',
    ]);
    for (const s of SCOPES) {
      expect([1, 2]).toContain(SCOPE_TIER[s]);
      expect(SCOPE_DESCRIPTIONS[s].length).toBeGreaterThan(10);
    }
    expect([...STEP_UP_SCOPES]).toEqual([
      'me:privacy',
      'me:destructive',
      'team:transcripts',
      'org:sessions',
      'admin:privilege',
    ]);
    expect(DEFAULT_SCOPE).toBe('me:read');
  });

  it('parses scope strings: unknown dropped, duplicates collapsed, canonical order', () => {
    expect(parseScopeString('admin:read bogus me:read me:read')).toEqual(['me:read', 'admin:read']);
    expect(parseScopeString('')).toEqual([]);
    expect(parseScopeString(undefined)).toEqual([]);
    expect(formatScopeString(['admin:read', 'me:read'])).toBe('me:read admin:read');
    expect(isScope('me:read')).toBe(true);
    expect(isScope('admin')).toBe(false);
  });

  it('applies the lowest refresh-family cap', () => {
    const day = 24 * 3600;
    expect(refreshAbsoluteSeconds(['me:read'], { githubAllowedOrgSet: false })).toBe(90 * day);
    expect(refreshAbsoluteSeconds(['me:read'], { githubAllowedOrgSet: true })).toBe(30 * day);
    expect(refreshAbsoluteSeconds(['me:read', 'org:sessions'], { githubAllowedOrgSet: true })).toBe(
      8 * 3600,
    );
  });
});
