import { CONFIGURABLE_JOBS } from '@ai-agents-observability/schemas';
import { describe, expect, it } from 'vitest';

import { CONFIGURABLE_JOB_NAMES, isKnownJob } from '../src/jobs/scheduler';

/**
 * The scheduler's configurable-job registry is built from the shared
 * `CONFIGURABLE_JOBS` in `packages/schemas`. This pins that the registry the
 * scheduler actually consults equals the shared list, and that every
 * configurable job is also accepted by the manual-trigger guard.
 */
describe('scheduler configurable-job registry', () => {
  it('equals the shared CONFIGURABLE_JOBS list', () => {
    expect([...CONFIGURABLE_JOB_NAMES].sort()).toEqual([...CONFIGURABLE_JOBS].sort());
  });

  it('accepts every configurable job as a known job', () => {
    for (const name of CONFIGURABLE_JOBS) {
      expect(isKnownJob(name)).toBe(true);
    }
  });
});
