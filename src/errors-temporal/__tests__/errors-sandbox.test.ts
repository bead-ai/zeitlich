import { bundleWorkflowCode, type Logger } from '@temporalio/worker';
import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';

const workflowsPath = fileURLToPath(
  new URL('./fixtures/errors-sandbox-workflow.ts', import.meta.url),
);

// Only the `zeitlich-source` condition from worker/webpack.ts: that hook also
// externalizes `node:` imports, which would hide the exact violation this
// test exists to catch. Temporal's bundler rejects Node builtins itself.
describe('errors-temporal in the workflow sandbox', () => {
  it('bundles with shared/errors, without Node builtins or runtime deps', async () => {
    // Webpack reports an import it cannot satisfy as a warning and leaves the
    // value `undefined`, so a bundle that "builds" can still throw the moment
    // the sandbox loads it. `ts-results` did exactly that: its ESM build has no
    // default export, which webpack picks and Node ESM does not.
    const messages: string[] = [];
    const record = (message: string): void => {
      messages.push(message);
    };
    const recordingLogger: Logger = {
      log: (_level, message) => record(message),
      trace: record,
      debug: record,
      info: record,
      warn: record,
      error: record,
    };
    const { code } = await bundleWorkflowCode({
      workflowsPath,
      logger: recordingLogger,
      webpackConfigHook: (config) => {
        config.resolve = {
          ...config.resolve,
          conditionNames: [
            'zeitlich-source',
            ...(config.resolve?.conditionNames ?? [
              'import',
              'module',
              'default',
            ]),
          ],
        };
        return config;
      },
    });
    expect(code).toContain('zeitlich.failure');
    expect(
      messages.filter((message) => message.includes('was not found in')),
    ).toEqual([]);
  }, 120_000);
});
