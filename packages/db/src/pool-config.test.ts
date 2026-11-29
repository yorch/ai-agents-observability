import { describe, expect, it } from 'vitest';

import { buildPoolConfig } from './pool-config';

describe('buildPoolConfig', () => {
  it('is just the URL when no options are given (web and ingest defaults unchanged)', () => {
    expect(buildPoolConfig('postgres://x')).toEqual({ connectionString: 'postgres://x' });
    expect(buildPoolConfig('postgres://x', {})).toEqual({ connectionString: 'postgres://x' });
  });

  it('maps pool size and the statement timeout onto pg pool options', () => {
    expect(buildPoolConfig('postgres://x', { max: 10, statementTimeoutMs: 15_000 })).toEqual({
      connectionString: 'postgres://x',
      max: 10,
      statement_timeout: 15_000,
    });
  });
});
