import { defineConfig, devices } from '@playwright/test';

const MOCK_PORT = 8899;
const APP_PORT = 8898;
const STATE = '.wrangler/e2e';

/** Browser tests against the built app, the real Worker with an empty local database, and mocked Notion and TickTick. */
export default defineConfig({
  testDir: 'test/e2e',
  // The app has one user and one automation, so all tests share its state and run in order.
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    ...devices['Desktop Chrome'],
    viewport: { width: 1440, height: 900 },
    baseURL: `http://localhost:${APP_PORT}`,
    trace: 'retain-on-failure',
  },
  webServer: [
    {
      command: 'node test/e2e/mock-server.mjs',
      env: { PORT: String(MOCK_PORT) },
      url: `http://127.0.0.1:${MOCK_PORT}/__state`,
    },
    {
      command: [
        `rm -rf ${STATE}`,
        `npx wrangler d1 migrations apply DB --local --persist-to ${STATE}`,
        `npx wrangler dev --port ${APP_PORT} --persist-to ${STATE} --env-file test/e2e/worker.env`,
      ].join(' && '),
      env: { CI: '1' },
      url: `http://localhost:${APP_PORT}/api/health`,
      timeout: 120_000,
    },
  ],
});
