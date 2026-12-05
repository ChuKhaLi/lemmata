// The config files vitest itself looks for in the root, in its own order.
export const CONFIG_FILES: string[] = ['vitest.config', 'vite.config'].flatMap((n) =>
  ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'].map((e) => n + e),
);
