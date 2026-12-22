import { defineConfig, devices } from '@playwright/test';

// Started by run.ts, which sets these. There is no `webServer` here on purpose: the servers need a
// migrated and seeded database first, and Playwright starts `webServer` before any setup.
const baseURL = process.env.E2E_WEB_URL;
if (!baseURL) {
  throw new Error('Start this suite with `bun run test:e2e`: it needs its own servers and data.');
}
const executablePath = process.env.E2E_CHROMIUM_PATH;

export default defineConfig({
  expect: { timeout: 10_000 },
  forbidOnly: Boolean(process.env.CI),
  outputDir: './results/tests',
  reporter: [['list']],
  // A failure here is a bug in the product or in the test. A retry would hide which.
  retries: 0,
  testDir: '.',
  // Not `*.test.ts` or `*.spec.ts`, so neither bun nor vitest ever picks these up.
  testMatch: '*.e2e.ts',
  timeout: 45_000,
  use: {
    ...devices['Desktop Chrome'],
    baseURL,
    launchOptions: executablePath ? { executablePath } : {},
    navigationTimeout: 20_000,
    screenshot: 'only-on-failure',
  },
  workers: 1,
});
