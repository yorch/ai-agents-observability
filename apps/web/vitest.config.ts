import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Workspace packages are imported as TS sources; inline them so vi.mock of
    // '@ai-agents-observability/*' reaches code that has moved into a package.
    server: { deps: { inline: [/@ai-agents-observability\//] } },
  },
});
