import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    workflow: 'src/workflow.ts',
    errors: 'src/errors.ts',
    inspect: 'src/lib/run-inspect/index.ts',
    'reader-view': 'src/lib/thread/reader-view.ts',
    'run-message': 'src/lib/run-message.ts',
    testing: 'src/testing/index.ts',
    'adapters/thread/index': 'src/adapters/thread/index.ts',
    'adapters/thread/langchain/index': 'src/adapters/thread/langchain/index.ts',
    'adapters/thread/langchain/workflow':
      'src/adapters/thread/langchain/proxy.ts',
    'adapters/thread/google-genai/index':
      'src/adapters/thread/google-genai/index.ts',
    'adapters/thread/google-genai/workflow':
      'src/adapters/thread/google-genai/proxy.ts',
    'adapters/thread/anthropic/index': 'src/adapters/thread/anthropic/index.ts',
    'adapters/thread/anthropic/workflow':
      'src/adapters/thread/anthropic/proxy.ts',
    'adapters/thread/openai/index': 'src/adapters/thread/openai/index.ts',
    'adapters/thread/openai/workflow': 'src/adapters/thread/openai/proxy.ts',
    'adapters/sandbox/daytona/index': 'src/adapters/sandbox/daytona/index.ts',
    'adapters/sandbox/daytona/workflow':
      'src/adapters/sandbox/daytona/proxy.ts',
    'adapters/sandbox/e2b/index': 'src/adapters/sandbox/e2b/index.ts',
    'adapters/sandbox/e2b/workflow': 'src/adapters/sandbox/e2b/proxy.ts',
    'adapters/browser/agentcore/index':
      'src/adapters/browser/agentcore/index.ts',
    'adapters/browser/agentcore/workflow':
      'src/adapters/browser/agentcore/proxy.ts',
    'adapters/browser/kernel/workflow': 'src/adapters/browser/kernel/proxy.ts',
    'adapters/mcp/index': 'src/adapters/mcp/index.ts',
    'adapters/mcp/workflow': 'src/adapters/mcp/proxy.ts',
  },
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: true,
  // tsdown puts code that entries share in chunks. Keep it so: several entries
  // reach the same module-level state (the metrics client, the failure
  // classes), which must exist once per process.
  outDir: 'dist',
  // `.js` and `.d.ts` for ESM, as `package.json` maps them; not `.mjs`.
  fixedExtension: false,
  // Check the packed exports and their types on CI, and fail the build there.
  publint: { enabled: 'ci-only', level: 'warning' },
  attw: { enabled: 'ci-only', level: 'error', profile: 'node16' },
  deps: {
    neverBundle: [
      /^@temporalio\//,
      /^@langchain\//,
      /^@google\//,
      /^@anthropic-ai\//,
      /^@daytonaio\//,
      /^@e2b\//,
      /^@aws-sdk\//,
      /^@aws-crypto\//,
      /^@smithy\//,
      /^@modelcontextprotocol\//,
      /^@opentelemetry\//,
      /^openai(\/|$)/,
      'redis',
      /^@redis\//,
      'zod',
      'ts-results',
      'vitest',
      '@mongodb-js/zstd',
      'node-liblzma',
    ],
  },
});
