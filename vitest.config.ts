import path from 'node:path';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, 'migrations')),
          // Synthetic values used only by the test suite.
          ENCRYPTION_KEY: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=',
          SETUP_TOKEN: 'test-setup-token',
          NOTION_API_BASE: 'https://notion.test',
          TICKTICK_API_BASE: 'https://ticktick.test',
          CLOUDFLARE_API_BASE: 'https://cloudflare.test',
        },
      },
    })),
  ],
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['test/e2e/**', 'node_modules/**'],
    setupFiles: ['./test/setup.ts'],
    // Some WSL hosts have a wall clock that briefly jumps ahead by seconds, which Vitest counts as test time.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
