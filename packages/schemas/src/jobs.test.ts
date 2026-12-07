import { describe, expect, it } from 'vitest';

import { CONFIGURABLE_JOBS } from './jobs';

describe('CONFIGURABLE_JOBS', () => {
  it('is non-empty', () => {
    expect(CONFIGURABLE_JOBS.length).toBeGreaterThan(0);
  });

  it('has unique job names', () => {
    expect(new Set(CONFIGURABLE_JOBS).size).toBe(CONFIGURABLE_JOBS.length);
  });

  it('has only non-empty, kebab-case names', () => {
    for (const name of CONFIGURABLE_JOBS) {
      expect(name).toMatch(/^[a-z][a-z-]*[a-z]$/);
    }
  });
});
