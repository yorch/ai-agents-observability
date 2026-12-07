import { CONFIGURABLE_JOBS as SHARED_CONFIGURABLE_JOBS } from '@ai-agents-observability/schemas';
import { describe, expect, it } from 'vitest';

import { CONFIGURABLE_JOBS } from '../src/lib/configurable-jobs';

describe('web configurable-job list', () => {
  it('is the shared definition in @ai-agents-observability/schemas', () => {
    expect([...CONFIGURABLE_JOBS].sort()).toEqual([...SHARED_CONFIGURABLE_JOBS].sort());
  });
});
