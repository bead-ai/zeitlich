import { createLangChainAdapter } from '../../adapters/thread/langchain/index.ts';
import { createLangChainThreadManager } from '../../adapters/thread/langchain/thread-manager.ts';
import { createRunAgentActivity } from '../../lib/activity.ts';
import { createFakeRedis } from '../../lib/thread/test-utils.ts';
import {
  type AgentTestEnvironment,
  type AgentTestWorker,
  createAgentTestEnvironment,
} from '../index.ts';
import type { LangChainAgentResult } from './fixtures/langchain-workflows.ts';

import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';

const redis = createFakeRedis();
const invoke = vi.fn(
  async (_messages: BaseMessage[]): Promise<AIMessage> => new AIMessage(''),
);

let env: AgentTestEnvironment;
let worker: AgentTestWorker;

beforeAll(async () => {
  env = await createAgentTestEnvironment();
  const adapter = createLangChainAdapter({
    redis,
    model: { model: 'test-model', invoke } as never,
  });
  worker = await env.worker({
    workflowsPath: fileURLToPath(
      new URL('./fixtures/langchain-workflows.ts', import.meta.url),
    ),
    activities: {
      ...adapter.createActivities('LangChainAgent'),
      ...createRunAgentActivity(
        env.client.workflow,
        adapter.invoker,
        'LangChainAgent',
      ),
    },
  });
}, 120_000);

afterAll(async () => {
  await env?.teardown();
});

it('runs an agent on the LangChain adapter through a tool call to its answer', async () => {
  invoke
    .mockResolvedValueOnce(
      new AIMessage({
        content: '',
        tool_calls: [{ id: 'call-1', name: 'Double', args: { value: 21 } }],
        usage_metadata: {
          input_tokens: 10,
          output_tokens: 2,
          total_tokens: 12,
        },
      }),
    )
    .mockResolvedValueOnce(
      new AIMessage({
        content: 'It is 42.',
        usage_metadata: {
          input_tokens: 15,
          output_tokens: 4,
          total_tokens: 19,
        },
      }),
    );

  const { result } = await worker.execute<LangChainAgentResult>(
    'LangChainAgent',
    { args: [{ prompt: 'Double 21.' }] },
  );

  expect(result).toMatchObject({
    exitReason: 'completed',
    finalText: 'It is 42.',
    usage: { totalInputTokens: 25, totalOutputTokens: 6, turns: 2 },
  });
  expect(
    invoke.mock.calls[1]?.[0].map(({ type, content }) => [type, content]),
  ).toEqual([
    ['system', 'You answer with the Double tool.'],
    ['human', 'Double 21.'],
    ['ai', ''],
    ['tool', '42'],
  ]);
  const thread = createLangChainThreadManager({
    redis,
    threadId: result.threadId,
  });
  expect((await thread.load()).map(({ type }) => type)).toEqual([
    'system',
    'human',
    'ai',
    'tool',
    'ai',
  ]);
});
