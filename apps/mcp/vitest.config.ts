import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Workspace packages are imported as TS sources; inline them so vi.mock of
    // sibling workspace packages reaches code inside this package.
    server: { deps: { inline: [/@ai-agents-observability\//] } },
    // The security suites run ~2300 cases, several building large payloads; under a
    // parallel turbo run the 5 s default flakes without any test being wrong.
    testTimeout: 20_000,
  },
});
