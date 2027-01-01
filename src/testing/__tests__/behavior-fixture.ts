import type { BaseAgentState } from '../../lib/types.ts';
import {
  type AgentTestEnvironment,
  type AgentTestWorker,
  createAgentTestEnvironment,
  createInMemorySandboxes,
  createScriptedModel,
  createStaticVirtualFs,
  createThreadRecorder,
  type ScriptedResponder,
  type TranscriptEntry,
} from '../index.ts';
import type {
  BehaviorActivities,
  BehaviorInput,
  BehaviorItem,
  BehaviorResult,
  BehaviorState,
  BehaviorWorkflowInput,
} from './fixtures/behavior-workflows.ts';

import type { WorkflowHandle } from '@temporalio/client';
import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest';
import { fileURLToPath } from 'node:url';

export function required<T>(value: T | undefined): T {
  if (value === undefined)
    throw new Error('Expected the recorded call or task to exist.');
  return value;
}

export const item = (id: string, value = id): BehaviorItem => ({ id, value });

export const update = (id: string, value = id) => ({
  name: 'Update',
  args: { id, value },
});

export const child = (
  prompt: string,
  background = false,
  extra: Record<string, unknown> = {},
) => ({
  name: 'BehaviorChild',
  args: { description: prompt, prompt, background, ...extra },
});

export const task = (subject: string) => ({
  name: 'TaskCreate',
  args: {
    subject,
    description: subject,
    activeForm: `Doing ${subject}`,
    metadata: {},
  },
});

export const launchId = (transcript: TranscriptEntry[]) => {
  const launch = transcript.find(
    (entry) =>
      entry.kind === 'tool_result' && entry.toolName === 'BehaviorChild',
  );
  return launch?.kind === 'tool_result'
    ? String(launch.content).match(/as task ([\w-]+)/)?.[1]
    : undefined;
};

export const updateResult: BehaviorActivities['updateItem'] = async (
  updatedItem,
) => ({
  toolResponse: `updated ${updatedItem.id}`,
  data: updatedItem,
  stateUpdate: {
    items: [updatedItem],
    notes: [updatedItem.id],
    marker: `handler:${updatedItem.id}`,
  },
});

export function useBehaviorFixture() {
  const threads = createThreadRecorder();
  const sandboxes = createInMemorySandboxes();
  const model = createScriptedModel<BaseAgentState & BehaviorState>({
    threads,
  });
  let childResponder:
    | ScriptedResponder<BaseAgentState & BehaviorState>
    | undefined;
  const childModel = createScriptedModel<BaseAgentState & BehaviorState>({
    threads,
    respond: (context) => childResponder?.(context),
  });
  const leafModel = createScriptedModel({ threads });
  const virtualFs = createStaticVirtualFs({});
  const updateItem = vi.fn<BehaviorActivities['updateItem']>(updateResult);
  let env: AgentTestEnvironment;
  let worker: AgentTestWorker;
  const handles: WorkflowHandle[] = [];
  const releases: Array<() => void> = [];

  beforeAll(async () => {
    env = await createAgentTestEnvironment();
    worker = await env.worker({
      workflowsPath: fileURLToPath(
        new URL('./fixtures/behavior-workflows.ts', import.meta.url),
      ),
      activities: {
        ...model.createActivities('BehaviorAgent', {
          client: env.client.workflow,
        }),
        ...childModel.createActivities('BehaviorChild', {
          client: env.client.workflow,
        }),
        ...leafModel.createActivities('BehaviorLeaf'),
        ...Object.assign(
          {},
          ...['BehaviorAgent', 'BehaviorChild', 'BehaviorLeaf'].map(
            (scope) => ({
              ...threads.createActivities('anthropic', scope),
              ...sandboxes.createActivities(scope),
            }),
          ),
        ),
        ...virtualFs.createActivities('BehaviorAgent'),
        updateItem,
      },
    });
  });

  afterAll(async () => {
    await env?.teardown();
  });

  beforeEach(() => {
    model.reset();
    childModel.reset();
    leafModel.reset();
    threads.reset();
    childResponder = undefined;
    virtualFs.reset();
    updateItem.mockReset().mockImplementation(updateResult);
  });

  afterEach(async () => {
    // A failed assertion must not leave a blocked activity consuming another test's script.
    for (const release of releases.splice(0)) release();
    for (const handle of handles.splice(0)) {
      if ((await handle.describe()).status.name === 'RUNNING')
        await handle.cancel();
      await handle.result().catch(() => undefined);
    }
  });

  function gate() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    releases.push(release);
    return { promise, release };
  }

  async function start(
    input: BehaviorInput = {},
    workflowInput?: BehaviorWorkflowInput,
  ) {
    const handle = await worker.start('BehaviorAgent', {
      args: [input, workflowInput],
    });
    handles.push(handle);
    return handle;
  }

  async function run(
    input: BehaviorInput = {},
    workflowInput?: BehaviorWorkflowInput,
  ) {
    const handle = await start(input, workflowInput);
    return { handle, result: (await handle.result()) as BehaviorResult };
  }

  const toolResults = (threadId: string, name?: string) =>
    threads
      .transcript(threadId)
      .entries.filter(
        (entry): entry is Extract<TranscriptEntry, { kind: 'tool_result' }> =>
          entry.kind === 'tool_result' && (!name || entry.toolName === name),
      );

  const notifications = (threadId: string) =>
    threads
      .transcript(threadId)
      .entries.filter(
        (entry) =>
          entry.kind === 'human' &&
          JSON.stringify(entry.content).includes('<subagent-notification'),
      );

  return {
    threads,
    sandboxes,
    model,
    childModel,
    leafModel,
    virtualFs,
    updateItem,
    gate,
    start,
    run,
    toolResults,
    notifications,
    replay: (handle: WorkflowHandle) => worker.replay(handle),
    workflowClient: () => env.client.workflow,
    setChildResponder: (
      responder: ScriptedResponder<BaseAgentState & BehaviorState> | undefined,
    ) => {
      childResponder = responder;
    },
  };
}
