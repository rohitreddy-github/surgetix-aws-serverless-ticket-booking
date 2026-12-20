import { defineConfig } from 'vitest/config';

/** Integration tests run against the DEPLOYED dev stage (npm run test:int). */
export default defineConfig({
  test: {
    include: ['tests/integration/**/*.int.test.ts'],
    setupFiles: ['tests/integration/setup-env.ts'],
    environment: 'node',
    testTimeout: 15 * 60_000,
    hookTimeout: 5 * 60_000,
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
