import { describe, expect, it, vi } from 'vitest';

const createClient = vi.fn((_url: string, _opts?: unknown) => ({ fake: true }));

vi.mock('@ai-agents-observability/db', () => ({
  createClient,
  withInteractiveOnly: (c: unknown) => c,
}));

describe('configureQueries client options', () => {
  it('passes pool size and statement timeout to createClient on first use, once', async () => {
    delete (globalThis as { _prismaAllRuns?: unknown })._prismaAllRuns;
    delete (globalThis as { _prismaGuarded?: unknown })._prismaGuarded;
    const { configureQueries, getPrisma } = await import('./db');
    configureQueries({
      client: { max: 7, statementTimeoutMs: 15_000 },
      databaseUrl: () => 'postgres://example/db',
    });
    // A later call never overrides the first configuration.
    configureQueries({ client: { max: 99 }, databaseUrl: 'postgres://other' });
    expect(createClient).not.toHaveBeenCalled(); // lazy
    getPrisma();
    getPrisma();
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(createClient).toHaveBeenCalledWith('postgres://example/db', {
      max: 7,
      statementTimeoutMs: 15_000,
    });
  });
});
