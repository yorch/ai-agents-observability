import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Workspace packages are imported as TS sources; inline them so vi.mock of
    // sibling workspace packages reaches code inside this package.
    server: { deps: { inline: [/@ai-agents-observability\//] } },
  },
});
