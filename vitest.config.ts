import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['**/node_modules/**', 'test/fixtures/**'],
    globalSetup: ['test/global-setup.ts'],
    // Tests that drive git or spawn processes take 2-4 s alone and passed 5 s under full-suite load.
    testTimeout: 30_000,
  },
});
