import { describe, expect, it } from 'vitest';

import {
  describeJobRun,
  JOB_DESCRIPTIONS,
  jobRunWarning,
  jobScheduleWarning,
} from './job-descriptions';
import { CONFIGURABLE_JOBS } from './jobs';
import { SENSITIVE_JOBS } from './mcp/tools/admin';

describe('job descriptions', () => {
  it('describes every job an admin can start', () => {
    for (const job of CONFIGURABLE_JOBS) {
      expect(JOB_DESCRIPTIONS[job]).toBeTruthy();
      expect(describeJobRun(job)).toMatch(/\.$/);
    }
  });

  it('warns before a run of every job that needs an extra approval', () => {
    for (const job of SENSITIVE_JOBS) {
      expect(jobRunWarning(job), job).toBeTruthy();
      expect(describeJobRun(job)).toBe(jobRunWarning(job));
      expect(jobScheduleWarning(job, true), job).toBeTruthy();
    }
    expect(jobRunWarning('refresh-caggs')).toBeNull();
    expect(jobRunWarning('toString')).toBeNull();
  });
});
