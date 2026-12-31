import { describe, expect, it, vi } from 'vitest';
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
} from '@langchain/core/messages';
import { createFakeRedis } from '../../../lib/thread/test-utils.ts';
import { createLangChainModelInvoker } from './model-invoker.ts';
import { createLangChainThreadManager } from './thread-manager.ts';
import { THREAD_TTL_SECONDS } from '../../../lib/thread/keys.ts';

function createMockRedis(stored: unknown[]) {
  return {
    exists: vi.fn().mockResolvedValue(1),
    lRange: vi.fn().mockResolvedValue(stored.map((m) => JSON.stringify(m))),
    lTrim: vi.fn().mockResolvedValue('OK'),
    del: vi.fn().mockResolvedValue(1),
    set: vi.fn().mockResolvedValue('OK'),
    rPush: vi.fn().mockResolvedValue(1),
    expire: vi.fn().mockResolvedValue(1),
    eval: vi.fn().mockResolvedValue(1),
  };
}

function createMockModel() {
  const response = {
    tool_calls: [],
    response_metadata: {},
    usage_metadata: { input_tokens: 1, output_tokens: 1 },
    toDict: () => ({ type: 'ai', data: { content: 'ok' } }),
  };
  return { model: 'test-model', invoke: vi.fn().mockResolvedValue(response) };
}

describe('createLangChainModelInvoker thread TTL', () => {
  // The tail message is stored under `assistant-1`, so the invoker's
  // `truncateFromId(assistant-1)` trims it and re-stamps the surviving
  // list key's TTL.
  const retriedThread = [
    new HumanMessage({ id: 'msg-1', content: 'hi' }).toDict(),
    new AIMessage({ id: 'assistant-1', content: 'prior' }).toDict(),
  ];
  const listKey = 'messages:thread:thread-1';
  const invokerConfig = {
    threadId: 'thread-1',
    assistantMessageId: 'assistant-1',
    state: { tools: [] } as never,
    agentName: 'Agent',
  };

  it('re-stamps trimmed hot keys at the configured ttlSeconds', async () => {
    const redis = createMockRedis(retriedThread);
    const model = createMockModel();
    const invoker = createLangChainModelInvoker({
      redis: redis as never,
      model: model as never,
      ttlSeconds: 3600,
    });

    await invoker(invokerConfig);

    expect(redis.lTrim).toHaveBeenCalledWith(listKey, 0, 0);
    expect(redis.expire).toHaveBeenCalledWith(listKey, 3600);
    expect(redis.expire).not.toHaveBeenCalledWith(listKey, THREAD_TTL_SECONDS);
  });

  it('defaults to THREAD_TTL_SECONDS when ttlSeconds is omitted', async () => {
    const redis = createMockRedis(retriedThread);
    const model = createMockModel();
    const invoker = createLangChainModelInvoker({
      redis: redis as never,
      model: model as never,
    });

    await invoker(invokerConfig);

    expect(redis.lTrim).toHaveBeenCalledWith(listKey, 0, 0);
    expect(redis.expire).toHaveBeenCalledWith(listKey, THREAD_TTL_SECONDS);
  });
});

describe('createLangChainModelInvoker', () => {
  const call = {
    threadId: 'thread-1',
    assistantMessageId: 'assistant-1',
    agentName: 'Agent',
  };

  async function setup(reply: () => Promise<AIMessage>) {
    const redis = createFakeRedis();
    const thread = createLangChainThreadManager({
      redis,
      threadId: call.threadId,
    });
    await thread.appendSystemMessage('sys', 'stored prompt');
    await thread.appendUserMessage('user', 'hi', { prefix: 'a file changed' });
    const invoke = vi.fn((_messages: BaseMessage[]) => reply());
    const invoker = createLangChainModelInvoker({
      redis,
      model: { model: 'test-model', invoke } as never,
    });
    return { thread, invoke, invoker };
  }

  it('saves the response under the assistant message id and returns it', async () => {
    const { thread, invoker } = await setup(
      async () =>
        new AIMessage({
          id: 'provider-id',
          content: 'hello',
          tool_calls: [{ id: 'c1', name: 'Echo', args: { text: 'x' } }],
          usage_metadata: {
            input_tokens: 100,
            output_tokens: 5,
            total_tokens: 105,
            input_token_details: { cache_read: 60, cache_creation: 30 },
          },
        }),
    );

    const response = await invoker({ ...call, state: { tools: [] } as never });

    expect(response).toMatchObject({
      resultAppended: true,
      text: 'hello',
      model: 'langchain:test-model',
      rawToolCalls: [{ id: 'c1', name: 'Echo', args: { text: 'x' } }],
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cachedReadTokens: 60,
        cachedWriteTokens: 30,
      },
    });
    const saved = await thread.load();
    expect(saved).toHaveLength(3);
    expect(saved.at(-1)).toEqual(response.message);
    expect(saved.at(-1)?.data.id).toBe('assistant-1');
  });

  it("sends the agent state's system prompt over the stored one, and no model-only marks", async () => {
    const { invoke, invoker } = await setup(async () => new AIMessage('ok'));

    await invoker({
      ...call,
      state: { tools: [], systemPrompt: 'live prompt' } as never,
    });

    expect(
      invoke.mock.calls[0]?.[0].map(({ type, content }) => ({ type, content })),
    ).toEqual([
      { type: 'system', content: 'live prompt' },
      {
        type: 'human',
        content: [
          { type: 'text', text: 'a file changed' },
          { type: 'text', text: 'hi' },
        ],
      },
    ]);
  });

  it('classifies a rate limit, and saves nothing', async () => {
    const { thread, invoker } = await setup(async () => {
      throw Object.assign(new Error('slow down'), { status: 429 });
    });

    await expect(
      invoker({ ...call, state: { tools: [] } as never }),
    ).rejects.toMatchObject({
      type: 'provider.throttled',
      nonRetryable: false,
    });
    expect(await thread.load()).toHaveLength(2);
  });
});
