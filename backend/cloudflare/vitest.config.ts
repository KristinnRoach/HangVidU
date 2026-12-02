import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vite-plus';

export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  return {
    test: {
      setupFiles: ['./test/apply-migrations.ts'],
    },
    plugins: [
      cloudflareTest({
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            TURN_KEY_API_TOKEN: 'test-turn-api-token',
            RINGER_DECLINE_KEY: 'test-ringer-decline-key',
          },
        },
        wrangler: { configPath: './wrangler.jsonc' },
      }),
    ],
  };
});
