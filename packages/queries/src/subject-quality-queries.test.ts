import { describe, expect, it } from 'vitest';
import { setQueriesDbForTesting } from './db';
import { getMcpQuality, getSkillQuality } from './subject-quality-queries';

// The real `Prisma.join`, which throws on an empty list: nobody visible in the
// range must be an empty result, not an error page.
describe('subject quality with nobody visible', () => {
  it.each([
    ['getSkillQuality', getSkillQuality],
    ['getMcpQuality', getMcpQuality],
  ])('%s returns no rows and runs no query', async (_name, query) => {
    setQueriesDbForTesting(
      new Proxy(
        {},
        {
          get: () => {
            throw new Error('no query expected');
          },
        },
      ) as never,
    );
    await expect(query([], new Date('2026-01-01'))).resolves.toEqual([]);
  });
});
