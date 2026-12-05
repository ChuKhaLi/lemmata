import { defineConfig } from 'vitest/config';

// ORDERS_CONFIG proves the evidence ran with this package's own config, not a repo-root one.
export default defineConfig({ test: { include: ['tests/**/*.test.ts'], env: { ORDERS_CONFIG: 'packages/api' } } });
