import { describe, expect, it } from 'vitest';

import { mcpErrorRate } from '../src/components/team-org/McpServerCard';

describe('mcpErrorRate', () => {
  it('is null, not 0, when no outcome was reported', () => {
    expect(mcpErrorRate({ totalDenies: 0, totalErrors: 0, totalKnown: 0 })).toBeNull();
  });

  it('divides by known outcomes, a denial included', () => {
    expect(mcpErrorRate({ totalDenies: 1, totalErrors: 1, totalKnown: 9 })).toBeCloseTo(0.2);
  });
});
