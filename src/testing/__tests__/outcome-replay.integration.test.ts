import { sourceWebpackConfigHook } from '../harness.ts';

import { historyFromJSON } from '@temporalio/common/proto-utils';
import { bundleWorkflowCode, Worker } from '@temporalio/worker';
import { beforeAll, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

let behaviorBundle: Awaited<ReturnType<typeof bundleWorkflowCode>>;
let boundaryBundle: Awaited<ReturnType<typeof bundleWorkflowCode>>;
let fileChangesBundle: Awaited<ReturnType<typeof bundleWorkflowCode>>;
beforeAll(async () => {
  behaviorBundle = await bundleWorkflowCode({
    workflowsPath: fileURLToPath(
      new URL('./fixtures/behavior-workflows.ts', import.meta.url),
    ),
    webpackConfigHook: sourceWebpackConfigHook,
  });
  boundaryBundle = await bundleWorkflowCode({
    workflowsPath: fileURLToPath(
      new URL('./fixtures/outcome-replay-workflows.ts', import.meta.url),
    ),
    webpackConfigHook: sourceWebpackConfigHook,
  });
  fileChangesBundle = await bundleWorkflowCode({
    workflowsPath: fileURLToPath(
      new URL('./fixtures/agent-workflows.ts', import.meta.url),
    ),
    webpackConfigHook: sourceWebpackConfigHook,
  });
});

it.each([
  'tool-usage',
  'tool-usage-child',
  'max-turns',
  'child-max-turns',
  'child-max-turns-child',
  'background-max-turns',
  'background-max-turns-child',
  'throw-max-turns',
  'file-changes',
])(
  'replays the deprecated-marker %s history and every workflow-task prefix',
  async (scenario) => {
    const history = historyFromJSON(
      JSON.parse(
        gunzipSync(
          await readFile(
            new URL(
              `./fixtures/histories/${scenario}-deprecated.json.gz`,
              import.meta.url,
            ),
          ),
        ).toString('utf8'),
      ),
    );
    const options = {
      workflowBundle:
        scenario === 'file-changes'
          ? fileChangesBundle
          : scenario === 'throw-max-turns'
            ? boundaryBundle
            : behaviorBundle,
    };
    const histories = [{ history, workflowId: 'fake' }];
    // Exercise resumption with activities still pending.
    for (let i = 0; i < (history.events?.length ?? 0); i++) {
      if (history.events?.[i]?.workflowTaskStartedEventAttributes) {
        histories.push({
          workflowId: 'fake',
          history: { ...history, events: history.events.slice(0, i + 1) },
        });
      }
    }
    // Reuse a replay worker for every prefix, while checking each result:
    // the batch API returns replay errors instead of throwing them.
    let checked = 0;
    for await (const result of Worker.runReplayHistories(options, histories)) {
      if (result.error) throw result.error;
      checked++;
    }
    expect(checked).toBe(histories.length);
  },
);
