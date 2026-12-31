import { defineConfig } from 'vitest/config';

// Each file boots its own Temporal test server, which the SDK downloads on
// first use. Set `TEMPORAL_CLI_PATH` to use a `temporal` binary you have.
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
    include: ['src/**/*.integration.test.ts'],
    pool: 'forks',
    maxWorkers: 1,
    isolate: true,
    // Server startup plus webpack bundling of the fixture workflows.
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
