import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    conditions: ['zeitlich-source', 'node', 'development|production'],
  },
  ssr: {
    resolve: {
      conditions: ['zeitlich-source', 'node', 'development|production'],
      externalConditions: ['zeitlich-source', 'node'],
    },
  },
  test: {
    globals: false,
    include: ['src/**/*.test.ts'],
    // These boot a Temporal test server; `npm run test:integration` runs them.
    exclude: ['**/node_modules/**', '**/*.integration.test.ts'],
  },
});
