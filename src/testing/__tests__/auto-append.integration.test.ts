import { createAnthropicAdapter } from '../../adapters/thread/anthropic/activities.ts';
import { createAnthropicModelInvoker } from '../../adapters/thread/anthropic/model-invoker.ts';
import type { StoredMessage } from '../../adapters/thread/anthropic/thread-manager.ts';
import { createRunAgentActivity } from '../../lib/activity.ts';
import type { ModelInvokerConfig } from '../../lib/model/types.ts';
import { getThreadListKey } from '../../lib/thread/keys.ts';
import { createFakeRedis } from '../../lib/thread/test-utils.ts';
import type { RouterContext } from '../../lib/tool-router/types.ts';
import {
  type AgentTestEnvironment,
  type AgentTestWorker,
  anthropicMessage,
  createAgentTestEnvironment,
} from '../index.ts';
import type {
  AutoAppendInput,
  AutoAppendResult,
} from './fixtures/auto-append-workflows.ts';

import type Anthropic from '@anthropic-ai/sdk';
import { Context } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';

// Real Temporal scheduling/retries/replay and real adapter code; only model
// and Redis IO are faked, matching the integration lane's existing services.
const redis = createFakeRedis();
const toolAttempts: number[] = [];
const modelAttempts: number[] = [];
const overwriteAttempts: number[] = [];
const savedResultIds: string[] = [];
const modelRequests: Anthropic.MessageCreateParams[] = [];
let varyToolResponseOnRetry = false;
let rewindScenario = false;
const deferred = () => {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
let slowStarted = deferred();
let slowCanceled = deferred();
let releaseSlow = deferred();
let slowFinished = false;
let retryToolAfterSave = false;
let retryModelAfterSave = false;
let retryOverwriteAfterSave = false;

const adapter = createAnthropicAdapter({ redis });
const invoker = createAnthropicModelInvoker({
  redis,
  model: 'test-model',
  client: {
    messages: {
      stream: (params: Anthropic.MessageCreateParams) => {
        modelRequests.push(params);
        const hasResult = params.messages.some(
          (candidate) =>
            Array.isArray(candidate.content) &&
            candidate.content.some((block) => block.type === 'tool_result'),
        );
        const message = anthropicMessage(
          rewindScenario
            ? modelRequests.length === 1
              ? {
                  toolCalls: [
                    { id: 'slow-call', name: 'Slow', args: {} },
                    { id: 'rewind-call', name: 'Rewind', args: {} },
                  ],
                }
              : { text: 'Rewound.' }
            : hasResult
              ? { text: 'Done.' }
              : {
                  toolCalls: [
                    {
                      id: 'echo-call',
                      name: 'Echo',
                      args: { text: 'original' },
                    },
                  ],
                },
        );
        return {
          async *[Symbol.asyncIterator]() {
            // No stream events: the response comes from `finalMessage`.
          },
          finalMessage: async () => message,
        };
      },
    },
  } as never,
});
const threadActivities = adapter.createActivities('AutoAppendAgent');
const echo = adapter.wrapHandler(async (args: { text: string }) => {
  const text = varyToolResponseOnRetry
    ? `attempt-${Context.current().info.attempt}`
    : args.text;
  return {
    toolResponse: text,
    data: { text },
    stateUpdate: { lastEcho: text },
  };
});
const slow = adapter.wrapHandler(async () => {
  slowStarted.resolve();
  await releaseSlow.promise;
  slowFinished = true;
  return { toolResponse: 'late orphan', data: null };
});

let env: AgentTestEnvironment;
let worker: AgentTestWorker;

const retryAfterSave = (): never => {
  throw ApplicationFailure.create({
    message: 'Simulated failure after saving the response',
    type: 'test.retry_after_save',
  });
};

const runModel = async (config: ModelInvokerConfig) => {
  modelAttempts.push(Context.current().info.attempt);
  const response = await invoker(config);
  if (
    retryModelAfterSave &&
    response.rawToolCalls.length > 0 &&
    Context.current().info.attempt === 1
  )
    retryAfterSave();
  return response;
};

beforeAll(async () => {
  env = await createAgentTestEnvironment();
  worker = await env.worker({
    workflowsPath: fileURLToPath(
      new URL('./fixtures/auto-append-workflows.ts', import.meta.url),
    ),
    activities: {
      ...threadActivities,
      ...adapter.createActivities('AutoAppendRewindAgent'),
      ...createRunAgentActivity(
        env.client.workflow,
        runModel,
        'AutoAppendRewindAgent',
      ),
      waitForSlowStart: async () => {
        await slowStarted.promise;
      },
      slow: async (args: Record<string, never>, context: RouterContext) => {
        Context.current().cancellationSignal.addEventListener(
          'abort',
          () => slowCanceled.resolve(),
          { once: true },
        );
        return slow(args, context);
      },
      ...createRunAgentActivity(
        env.client.workflow,
        runModel,
        'AutoAppendAgent',
      ),
      echo: async (args: { text: string }, context: RouterContext) => {
        toolAttempts.push(Context.current().info.attempt);
        const response = await echo(args, context);
        if (response.resultMessageId !== undefined)
          savedResultIds.push(response.resultMessageId);
        if (retryToolAfterSave && Context.current().info.attempt === 1)
          retryAfterSave();
        return response;
      },
      anthropicAutoAppendAgentAppendToolResult: async (
        ...args: Parameters<
          typeof threadActivities.anthropicAutoAppendAgentAppendToolResult
        >
      ) => {
        overwriteAttempts.push(Context.current().info.attempt);
        await threadActivities.anthropicAutoAppendAgentAppendToolResult(
          ...args,
        );
        if (retryOverwriteAfterSave && Context.current().info.attempt === 1)
          retryAfterSave();
      },
    },
  });
});

afterAll(async () => {
  await env?.teardown();
});
beforeEach(() => {
  redis._store.clear();
  redis._ttls.clear();
  for (const calls of [
    toolAttempts,
    modelAttempts,
    overwriteAttempts,
    savedResultIds,
    modelRequests,
  ])
    calls.length = 0;
  varyToolResponseOnRetry = false;
  rewindScenario = false;
  slowStarted = deferred();
  slowCanceled = deferred();
  releaseSlow = deferred();
  slowFinished = false;
  retryToolAfterSave = false;
  retryModelAfterSave = false;
  retryOverwriteAfterSave = false;
});

const run = (input: AutoAppendInput) =>
  worker.execute<AutoAppendResult>('AutoAppendAgent', { args: [input] });
const load = async (threadId: string): Promise<StoredMessage[]> =>
  (await redis.lRange(getThreadListKey('messages', threadId), 0, -1)).map(
    (raw) => JSON.parse(raw) as StoredMessage,
  );
function isToolResultBlock(block: {
  type: string;
}): block is Anthropic.Messages.ToolResultBlockParam {
  return block.type === 'tool_result';
}

const toolResults = (messages: StoredMessage[]) =>
  messages.flatMap((stored) => {
    const message = stored.message;
    if (message.role === 'system' || !Array.isArray(message.content)) return [];
    return message.content
      .filter((block) => block.type === 'tool_result')
      .map((block) => ({ id: stored.id, content: block.content }));
  });
const scheduledActivities = async (
  handle: Awaited<ReturnType<AgentTestWorker['start']>>,
) =>
  (await handle.fetchHistory()).events?.flatMap(
    (event) =>
      event.activityTaskScheduledEventAttributes?.activityType?.name ?? [],
  ) ?? [];

describe.each([false, true])(
  'response persistence (parallel tools: %s)',
  (parallel) => {
    it('saves model and tool messages without extra append activities for observing hooks', async () => {
      const { result, handle } = await run({ parallel });
      expect(result).toMatchObject({ finalText: 'Done.', hookCalls: 1 });
      expect(toolResults(await load(result.threadId))).toEqual([
        { id: savedResultIds[0], content: 'original' },
      ]);
      const activities = await scheduledActivities(handle);
      expect(
        activities.filter(
          (name) =>
            name.endsWith('AppendAgentMessage') ||
            name.endsWith('AppendToolResult'),
        ),
      ).toEqual([]);
      expect(modelAttempts).toEqual([1, 1]);
      await worker.replay(handle);
    });

    it('reruns a tool activity after saving without duplicating its result', async () => {
      retryToolAfterSave = true;
      const { result, handle } = await run({ parallel });
      expect(result.finalText).toBe('Done.');
      expect(toolAttempts).toEqual([1, 2]);
      expect(savedResultIds).toHaveLength(2);
      expect(savedResultIds[0]).toBe(savedResultIds[1]);
      expect(toolResults(await load(result.threadId))).toEqual([
        { id: savedResultIds[0], content: 'original' },
      ]);
      expect(
        (await scheduledActivities(handle)).filter((name) =>
          name.endsWith('AppendToolResult'),
        ),
      ).toEqual([]);
      await worker.replay(handle);
    });

    it('uses the successful retry content consistently in the model thread and workflow state', async () => {
      retryToolAfterSave = true;
      varyToolResponseOnRetry = true;
      const { result, handle } = await run({ parallel });
      expect(toolAttempts).toEqual([1, 2]);
      expect(result.echoText).toBe('attempt-2');
      expect(toolResults(await load(result.threadId))).toEqual([
        { id: savedResultIds[0], content: 'attempt-2' },
      ]);
      await worker.replay(handle);
    });

    it('retries a model activity after saving and restores the pre-call thread', async () => {
      retryModelAfterSave = true;
      const { result, handle } = await run({ parallel });
      expect(modelAttempts).toEqual([1, 2, 1]);
      expect(modelRequests[0]?.messages).toEqual(modelRequests[1]?.messages);
      const messages = await load(result.threadId);
      expect(
        messages.filter((stored) => stored.message.role === 'assistant'),
      ).toHaveLength(2);
      expect(new Set(messages.map((stored) => stored.id)).size).toBe(
        messages.length,
      );
      expect(toolResults(messages)).toHaveLength(1);
      expect(
        (await scheduledActivities(handle)).filter((name) =>
          name.endsWith('AppendAgentMessage'),
        ),
      ).toEqual([]);
      await worker.replay(handle);
    });

    it('overwrites a hook-modified result in place and deduplicates overwrite activity retries', async () => {
      retryToolAfterSave = true;
      retryOverwriteAfterSave = true;
      const { result, handle } = await run({
        parallel,
        replacement: 'hook replacement',
      });
      expect(result.hookCalls).toBe(1);
      expect(toolAttempts).toEqual([1, 2]);
      expect(overwriteAttempts).toEqual([1, 2]);
      expect(toolResults(await load(result.threadId))).toEqual([
        { id: savedResultIds[0], content: 'hook replacement' },
      ]);
      expect(
        (await scheduledActivities(handle)).filter((name) =>
          name.endsWith('AppendToolResult'),
        ),
      ).toEqual(['anthropicAutoAppendAgentAppendToolResult']);
      const lastRequest = modelRequests[modelRequests.length - 1];
      expect(
        lastRequest?.messages
          .flatMap((message) =>
            Array.isArray(message.content) ? message.content : [],
          )
          .filter(isToolResultBlock)
          .map((block) => block.content),
      ).toEqual(['hook replacement']);
      await worker.replay(handle);
    });
  },
);

it('waits for a canceled tool body before rewinding and prevents a late orphan result', async () => {
  rewindScenario = true;
  const handle = await worker.start('AutoAppendRewindAgent', { args: [{}] });
  try {
    await slowCanceled.promise;
    expect(slowFinished).toBe(false);
    expect(modelRequests).toHaveLength(1);
    releaseSlow.resolve();
    const result = (await handle.result()) as AutoAppendResult;
    expect(slowFinished).toBe(true);
    expect(result.finalText).toBe('Rewound.');
    expect(modelRequests).toHaveLength(2);
    const messages = await load(result.threadId);
    expect(toolResults(messages)).toEqual([]);
    expect(
      messages.filter((message) => message.message.role === 'assistant'),
    ).toHaveLength(1);
    await worker.replay(handle);
  } finally {
    releaseSlow.resolve();
  }
});
