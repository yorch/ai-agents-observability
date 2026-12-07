import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  oxc: { jsx: { runtime: 'automatic' } },
  // tsconfig keeps jsx: preserve for Next; tests that render a component need a real transform.
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  test: {
    // Workspace packages are imported as TS sources; inline them so vi.mock of
    // '@ai-agents-observability/*' reaches code that has moved into a package.
    server: { deps: { inline: [/@ai-agents-observability\//] } },
  },
});
