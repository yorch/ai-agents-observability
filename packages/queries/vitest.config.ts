import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Workspace packages are imported as TS sources; inline them so vi.mock of
    // sibling workspace packages reaches code inside this package.
    server: { deps: { inline: [/@ai-agents-observability\//] } },
    // Several files here pay a cold dynamic import of a large module graph on first
    // use; under a loaded parallel `turbo run test` the 5 s default flakes (seen as
    // effectiveness-queries / roi-queries timeouts) while every file passes alone.
    testTimeout: 20_000,
  },
});
