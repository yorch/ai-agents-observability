import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // tsconfig keeps jsx: preserve for Next; tests that render a component need a real transform.
  oxc: { jsx: { runtime: 'automatic' } },
  // Route handlers import `@/lib/*`; mirror the tsconfig path so a route can be
  // imported and exercised directly.
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  test: {
    // Workspace packages are imported as TS sources; inline them so vi.mock of
    // '@ai-agents-observability/*' reaches code that has moved into a package.
    server: { deps: { inline: [/@ai-agents-observability\//] } },
  },
});
