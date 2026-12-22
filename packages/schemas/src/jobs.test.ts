import { describe, expect, it } from 'vitest';

import { CONFIGURABLE_JOBS, MAINTENANCE_JOBS } from './jobs';

describe('CONFIGURABLE_JOBS', () => {
  it('is non-empty', () => {
    expect(CONFIGURABLE_JOBS.length).toBeGreaterThan(0);
  });

  it('has unique job names', () => {
    expect(new Set(CONFIGURABLE_JOBS).size).toBe(CONFIGURABLE_JOBS.length);
  });

  it('shares no name with the maintenance jobs, which must never get a schedule', () => {
    const configurable = new Set<string>(CONFIGURABLE_JOBS);
    expect(MAINTENANCE_JOBS.filter((name) => configurable.has(name))).toEqual([]);
  });

  it('has only non-empty, kebab-case names', () => {
    for (const name of CONFIGURABLE_JOBS) {
      expect(name).toMatch(/^[a-z][a-z-]*[a-z]$/);
    }
  });
});
