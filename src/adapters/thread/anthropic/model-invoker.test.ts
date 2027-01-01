import * as activity from '../../../lib/activity.ts';
import { THREAD_TTL_SECONDS } from '../../../lib/thread/keys.ts';
import { createThreadManager } from '../../../lib/thread/manager.ts';
import { createFakeRedis } from '../../../lib/thread/test-utils.ts';
import { createAnthropicModelInvoker } from './model-invoker.ts';
import type { StoredMessage } from './thread-manager.ts';

import type Anthropic from '@anthropic-ai/sdk';
import { CancelledFailure } from '@temporalio/common';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

function createMockRedis(stored: StoredMessage[]) {
  return {
    exists: vi.fn().mockResolvedValue(1),
    get: vi.fn().mockResolvedValue(null),
    lRange: vi.fn().mockResolvedValue(stored.map((m) => JSON.stringify(m))),
    lTrim: vi.fn().mockResolvedValue('OK'),
    del: vi.fn().mockResolvedValue(1),
    set: vi.fn().mockResolvedValue('OK'),
    rPush: vi.fn().mockResolvedValue(1),
    expire: vi.fn().mockResolvedValue(1),
    eval: vi.fn().mockResolvedValue(1),
  };
}

function createMockClient() {
  const finalMessage: Anthropic.Messages.Message = {
    id: 'msg-response',
    type: 'message',
    role: 'assistant',
    container: null,
    diagnostics: null,
    model: 'claude-test',
    content: [{ type: 'text', text: 'ok', citations: null }],
    stop_details: null,
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: {
      cache_creation: null,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      inference_geo: null,
      input_tokens: 1,
      output_tokens: 1,
      server_tool_use: null,
      service_tier: null,
      output_tokens_details: null,
      speed: null,
    },
  };
  const stream = {
    async *[Symbol.asyncIterator]() {
      // No stream events: the response comes from `finalMessage`.
    },
    finalMessage: vi.fn().mockResolvedValue(finalMessage),
  };
  const client = {
    messages: {
      stream: vi.fn().mockReturnValue(stream),
    },
  };
  return { client, stream };
}

describe('createAnthropicModelInvoker prompt caching', () => {
  it('sends explicit block-level cache_control by default', async () => {
    const redis = createMockRedis([
      { id: 'msg-1', message: { role: 'user', content: 'hello' } },
    ]);
    const { client } = createMockClient();
    const invoker = createAnthropicModelInvoker({
      redis: redis as never,
      client: client,
      model: 'claude-test',
    });

    await invoker({
      threadId: 'thread-1',
      assistantMessageId: 'assistant-1',
      state: { tools: [] } as never,
      agentName: 'Agent',
    });

    const params = client.messages.stream.mock.calls[0]?.[0] as
      | Anthropic.MessageCreateParams
      | undefined;
    expect(params).toBeDefined();
    expect(params).not.toHaveProperty('cache_control');
    expect(params?.messages[0]?.content).toEqual([
      {
        type: 'text',
        text: 'hello',
        cache_control: { type: 'ephemeral', ttl: '5m' },
      },
    ]);
  });

  it('writes the thread at the TTL set for a call with background work pending', async () => {
    const redis = createMockRedis([
      { id: 'msg-1', message: { role: 'user', content: 'hello' } },
    ]);
    const { client } = createMockClient();
    const invoker = createAnthropicModelInvoker({
      redis: redis as never,
      client: client,
      model: 'claude-test',
      promptCache: { ttlWhileBackgroundPending: '1h' },
    });
    const call = {
      threadId: 'thread-1',
      assistantMessageId: 'assistant-1',
      state: { tools: [] } as never,
      agentName: 'Agent',
    };

    await invoker(call);
    await invoker({ ...call, backgroundPending: true });

    const ttls = client.messages.stream.mock.calls.map(
      (sent) => JSON.stringify(sent[0]).match(/"ttl":"(\w+)"/)?.[1],
    );
    expect(ttls).toEqual(['5m', '1h']);
  });

  it('can disable prompt caching', async () => {
    const redis = createMockRedis([
      { id: 'msg-1', message: { role: 'user', content: 'hello' } },
    ]);
    const { client } = createMockClient();
    const invoker = createAnthropicModelInvoker({
      redis: redis as never,
      client: client,
      model: 'claude-test',
      promptCache: false,
    });

    await invoker({
      threadId: 'thread-1',
      assistantMessageId: 'assistant-1',
      state: { tools: [] } as never,
      agentName: 'Agent',
    });

    const params = client.messages.stream.mock.calls[0]?.[0] as
      | Anthropic.MessageCreateParams
      | undefined;
    expect(params?.messages[0]?.content).toBe('hello');
  });
});

describe('createAnthropicModelInvoker model resolution', () => {
  const spec = {
    bedrock: 'global.anthropic.claude-sonnet-4-6',
    'bedrock-mantle': 'anthropic.claude-sonnet-4-6',
    vertex: 'claude-sonnet-4-6@20260115',
  };
  const invokerConfig = {
    threadId: 'thread-1',
    assistantMessageId: 'assistant-1',
    state: { tools: [] } as never,
    agentName: 'Agent',
  };

  async function modelSentFor(
    provider?: 'bedrock' | 'bedrock-mantle' | 'vertex',
  ) {
    const redis = createMockRedis([
      { id: 'msg-1', message: { role: 'user', content: 'hello' } },
    ]);
    const { client } = createMockClient();
    const invoker = createAnthropicModelInvoker({
      redis: redis as never,
      client: client,
      model: spec,
      ...(provider !== undefined && { provider }),
    });

    await invoker(invokerConfig);

    const params = client.messages.stream.mock.calls[0]?.[0] as
      | Anthropic.MessageCreateParams
      | undefined;
    return params?.model;
  }

  it('sends the active provider model id', async () => {
    await expect(modelSentFor('bedrock')).resolves.toBe(spec.bedrock);
    await expect(modelSentFor('bedrock-mantle')).resolves.toBe(
      spec['bedrock-mantle'],
    );
    await expect(modelSentFor('vertex')).resolves.toBe(spec.vertex);
  });

  it('defaults to the Bedrock id when no provider is given', async () => {
    await expect(modelSentFor()).resolves.toBe(spec.bedrock);
  });

  // Eager so a half-configured model surfaces when the worker registers its
  // activities, not on the first invocation inside a running workflow.
  it('throws when the spec omits the active provider, before any call', () => {
    const redis = createMockRedis([]);
    const { client } = createMockClient();

    expect(() =>
      createAnthropicModelInvoker({
        redis: redis as never,
        client: client,
        model: { bedrock: spec.bedrock },
        provider: 'vertex',
      }),
    ).toThrow(/No "vertex" model id configured/);
    expect(client.messages.stream).not.toHaveBeenCalled();
  });
});

describe('createAnthropicModelInvoker thinking and output config', () => {
  const invokerConfig = {
    threadId: 'thread-1',
    assistantMessageId: 'assistant-1',
    state: { tools: [] } as never,
    agentName: 'Agent',
  };

  async function paramsFor(
    overrides: Partial<Parameters<typeof createAnthropicModelInvoker>[0]>,
    usage?: Partial<Anthropic.Messages.Usage>,
    state: unknown = invokerConfig.state,
  ) {
    const redis = createMockRedis([
      { id: 'msg-1', message: { role: 'user', content: 'hello' } },
    ]);
    const { client, stream } = createMockClient();
    if (usage) {
      const finalMessage =
        (await stream.finalMessage()) as Anthropic.Messages.Message;
      stream.finalMessage.mockResolvedValue({
        ...finalMessage,
        usage: { ...finalMessage.usage, ...usage },
      });
    }
    const invoker = createAnthropicModelInvoker({
      redis: redis as never,
      client: client,
      model: 'claude-test',
      ...overrides,
    });

    const response = await invoker({ ...invokerConfig, state: state as never });

    return {
      params: client.messages.stream.mock.calls[0]?.[0] as
        | Anthropic.MessageCreateParams
        | undefined,
      response,
    };
  }

  it('forwards thinking and output_config to the request', async () => {
    const { params } = await paramsFor({
      thinking: { type: 'adaptive' },
      outputConfig: { effort: 'max' },
    });

    expect(params?.thinking).toEqual({ type: 'adaptive' });
    expect(params?.output_config).toEqual({ effort: 'max' });
  });

  it("sends the session's answer schema as a strict output_config.format, beside the effort", async () => {
    const { params, response } = await paramsFor(
      { outputConfig: { effort: 'high' } },
      undefined,
      {
        tools: [],
        outputFormat: {
          type: 'object',
          properties: { passed: { type: 'boolean' } },
          required: ['passed'],
        },
      },
    );

    expect(params?.output_config).toEqual({
      effort: 'high',
      format: {
        type: 'json_schema',
        schema: {
          type: 'object',
          properties: { passed: { type: 'boolean' } },
          required: ['passed'],
          additionalProperties: false,
        },
      },
    });
    expect(typeof response.text).toBe('string');
  });

  it('sends the request onPrepareRequest returns, with the cache marked after it', async () => {
    const { params } = await paramsFor({
      onPrepareRequest: (request) => ({ ...request, system: 'rewritten' }),
    });

    expect(params?.system).toBe('rewritten');
    expect(params?.messages).toHaveLength(1);
  });

  it('omits both fields when unset, leaving the model defaults in place', async () => {
    const { params } = await paramsFor({});

    expect(params).not.toHaveProperty('thinking');
    expect(params).not.toHaveProperty('output_config');
  });

  it('reports thinking tokens as reasonTokens', async () => {
    const { response } = await paramsFor(
      { thinking: { type: 'adaptive' } },
      { output_tokens_details: { thinking_tokens: 512 } },
    );

    expect(response.usage?.reasonTokens).toBe(512);
  });

  it('leaves reasonTokens undefined when the response omits the details', async () => {
    const { response } = await paramsFor({});

    expect(response.usage?.reasonTokens).toBeUndefined();
  });

  it('keys usage by provider and served model, splitting out 1-hour cache writes', async () => {
    const { response } = await paramsFor(
      { provider: 'vertex', model: { vertex: 'claude-test@1' } },
      {
        cache_creation_input_tokens: 300,
        cache_creation: {
          ephemeral_1h_input_tokens: 200,
          ephemeral_5m_input_tokens: 100,
        },
        cache_read_input_tokens: 40,
      },
    );

    expect(response.model).toBe('vertex:claude-test');
    expect(response.usage).toEqual({
      inputTokens: 1,
      outputTokens: 1,
      cachedWriteTokens: 300,
      cachedWrite1hTokens: 200,
      cachedReadTokens: 40,
    });
  });

  it('records the usage of a refusal before failing the call', async () => {
    const recordBilledUsage = vi
      .spyOn(activity, 'recordBilledUsage')
      .mockImplementation(() => undefined);
    const redis = createMockRedis([
      { id: 'msg-1', message: { role: 'user', content: 'hello' } },
    ]);
    const { client, stream } = createMockClient();
    const finalMessage =
      (await stream.finalMessage()) as Anthropic.Messages.Message;
    stream.finalMessage.mockResolvedValue({
      ...finalMessage,
      stop_reason: 'refusal',
      usage: { ...finalMessage.usage, input_tokens: 900, output_tokens: 3 },
    });
    const invoker = createAnthropicModelInvoker({
      redis: redis as never,
      client: client,
      model: 'claude-test',
    });

    await expect(invoker(invokerConfig)).rejects.toThrow();

    expect(recordBilledUsage).toHaveBeenCalledWith(
      'bedrock:claude-test',
      expect.objectContaining({ inputTokens: 900, outputTokens: 3 }),
    );
    recordBilledUsage.mockRestore();
  });
});

describe('createAnthropicModelInvoker thread TTL', () => {
  // The tail message is stored under `assistant-1`, so the invoker's
  // `truncateFromId(assistant-1)` trims it and re-stamps the surviving
  // list key's TTL.
  const retriedThread: StoredMessage[] = [
    { id: 'msg-1', message: { role: 'user', content: 'hi' } },
    { id: 'assistant-1', message: { role: 'assistant', content: 'prior' } },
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
    const { client } = createMockClient();
    const invoker = createAnthropicModelInvoker({
      redis: redis as never,
      client: client,
      model: 'claude-test',
      ttlSeconds: 3600,
    });

    await invoker(invokerConfig);

    expect(redis.lTrim).toHaveBeenCalledWith(listKey, 0, 0);
    expect(redis.expire).toHaveBeenCalledWith(listKey, 3600);
    expect(redis.expire).not.toHaveBeenCalledWith(listKey, THREAD_TTL_SECONDS);
  });

  it('defaults to THREAD_TTL_SECONDS when ttlSeconds is omitted', async () => {
    const redis = createMockRedis(retriedThread);
    const { client } = createMockClient();
    const invoker = createAnthropicModelInvoker({
      redis: redis as never,
      client: client,
      model: 'claude-test',
    });

    await invoker(invokerConfig);

    expect(redis.lTrim).toHaveBeenCalledWith(listKey, 0, 0);
    expect(redis.expire).toHaveBeenCalledWith(listKey, THREAD_TTL_SECONDS);
  });
});

describe('createAnthropicModelInvoker cancellation', () => {
  const invokerConfig = {
    threadId: 'thread-1',
    assistantMessageId: 'assistant-1',
    state: { tools: [] } as never,
    agentName: 'Agent',
  };

  // Truncate and load each probe the thread; the third probe is the save.
  function failOnSave(
    redis: ReturnType<typeof createMockRedis>,
    error: Error,
    onSave?: () => void,
  ) {
    let probes = 0;
    redis.exists.mockImplementation(async () => {
      probes += 1;
      if (probes < 3) return 1;
      onSave?.();
      throw error;
    });
  }

  function createAbortingClient(error: Error) {
    const stream = {
      [Symbol.asyncIterator]() {
        return {
          next: async () => {
            throw error;
          },
        };
      },
      finalMessage: vi.fn(),
    };
    return {
      client: {
        messages: {
          stream: vi.fn().mockReturnValue(stream),
        },
      },
    };
  }

  it('rethrows stream abort as CancelledFailure when the activity was cancelled', async () => {
    const abort = new AbortController();
    abort.abort();
    vi.spyOn(activity, 'getActivityContext').mockReturnValue({
      signal: abort.signal,
      attempt: 1,
    });

    const redis = createMockRedis([
      { id: 'msg-1', message: { role: 'user', content: 'hello' } },
    ]);
    const abortError = new Error('Request was aborted.');
    const { client } = createAbortingClient(abortError);
    const invoker = createAnthropicModelInvoker({
      redis: redis as never,
      client: client,
      model: 'claude-test',
    });

    await expect(invoker(invokerConfig)).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof CancelledFailure &&
        error.message === 'Anthropic stream aborted' &&
        error.cause === abortError,
    );
  });

  it('does not save the answer when a cancelled activity still receives one', async () => {
    const abort = new AbortController();
    abort.abort();
    const context = vi.spyOn(activity, 'getActivityContext').mockReturnValue({
      signal: abort.signal,
      attempt: 1,
    });
    try {
      const redis = createMockRedis([
        { id: 'msg-1', message: { role: 'user', content: 'hello' } },
      ]);
      const { client } = createMockClient();
      const invoker = createAnthropicModelInvoker({
        redis: redis as never,
        client: client,
        model: 'claude-test',
      });

      await expect(
        invoker({
          threadId: 'thread-1',
          assistantMessageId: 'assistant-1',
          state: { tools: [] } as never,
          agentName: 'Agent',
        }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof CancelledFailure &&
          error.message === 'Anthropic stream aborted',
      );
      expect(redis.eval).not.toHaveBeenCalled();
      expect(redis.rPush).not.toHaveBeenCalled();
    } finally {
      context.mockRestore();
    }
  });

  it('reports a missing thread as cancellation when the save is aborted', async () => {
    const abort = new AbortController();
    const context = vi.spyOn(activity, 'getActivityContext').mockReturnValue({
      signal: abort.signal,
      attempt: 1,
    });
    const recordBilledUsage = vi
      .spyOn(activity, 'recordBilledUsage')
      .mockImplementation(() => undefined);
    const missing = new Error(
      'Thread "thread-1" (key: messages) does not exist',
    );
    try {
      const redis = createMockRedis([
        { id: 'msg-1', message: { role: 'user', content: 'hello' } },
      ]);
      failOnSave(redis, missing, () => abort.abort());
      const { client } = createMockClient();
      const invoker = createAnthropicModelInvoker({
        redis: redis as never,
        client: client,
        model: 'claude-test',
      });

      await expect(invoker(invokerConfig)).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof CancelledFailure &&
          error.message === 'Anthropic stream aborted' &&
          error.cause === missing,
      );
      expect(recordBilledUsage).not.toHaveBeenCalled();
    } finally {
      context.mockRestore();
      recordBilledUsage.mockRestore();
    }
  });

  it('lets a missing thread through when the activity is still running', async () => {
    const recordBilledUsage = vi
      .spyOn(activity, 'recordBilledUsage')
      .mockImplementation(() => undefined);
    const missing = new Error(
      'Thread "thread-1" (key: messages) does not exist',
    );
    try {
      const redis = createMockRedis([
        { id: 'msg-1', message: { role: 'user', content: 'hello' } },
      ]);
      failOnSave(redis, missing);
      const { client } = createMockClient();
      const invoker = createAnthropicModelInvoker({
        redis: redis as never,
        client: client,
        model: 'claude-test',
      });

      await expect(invoker(invokerConfig)).rejects.toBe(missing);
      expect(recordBilledUsage).toHaveBeenCalledTimes(1);
    } finally {
      recordBilledUsage.mockRestore();
    }
  });

  it('does not swallow stream abort when the activity was not cancelled', async () => {
    const redis = createMockRedis([
      { id: 'msg-1', message: { role: 'user', content: 'hello' } },
    ]);
    const abortError = new Error('Request was aborted.');
    const { client } = createAbortingClient(abortError);
    const invoker = createAnthropicModelInvoker({
      redis: redis as never,
      client: client,
      model: 'claude-test',
    });

    await expect(invoker(invokerConfig)).rejects.toBe(abortError);
  });
});

describe('createAnthropicModelInvoker system prompt from state', () => {
  const threadSystem: StoredMessage[] = [
    {
      id: 'sys',
      message: { role: 'user', content: 'prompt stored on the thread' },
      isSystem: true,
    },
    { id: 'msg-1', message: { role: 'user', content: 'hello' } },
  ];

  async function systemSent(state: {
    tools: unknown[];
    systemPrompt?: unknown;
  }) {
    const redis = createMockRedis(threadSystem);
    const { client } = createMockClient();
    const invoker = createAnthropicModelInvoker({
      redis: redis as never,
      client: client,
      model: 'claude-test',
      promptCache: false,
    });

    await invoker({
      threadId: 'thread-1',
      assistantMessageId: 'assistant-1',
      state: state as never,
      agentName: 'Agent',
    });

    const params = client.messages.stream.mock.calls[0]?.[0] as
      | Anthropic.MessageCreateParams
      | undefined;
    return params?.system;
  }

  it('uses state.systemPrompt even when the thread already has a system message', async () => {
    await expect(
      systemSent({ tools: [], systemPrompt: 'prompt from initial state' }),
    ).resolves.toBe('prompt from initial state');
  });

  it('forwards text-block system prompts from state, including cache_control', async () => {
    const blocks = [
      { type: 'text' as const, text: 'base' },
      {
        type: 'text' as const,
        text: 'task',
        cache_control: { type: 'ephemeral' as const, ttl: '1h' as const },
      },
    ];
    await expect(
      systemSent({ tools: [], systemPrompt: blocks }),
    ).resolves.toEqual(blocks);
  });

  it('lifts a Bedrock cachePoint on the live system prompt into cache_control', async () => {
    await expect(
      systemSent({
        tools: [],
        systemPrompt: [
          { type: 'text', text: 'base' },
          { type: 'text', text: 'task' },
          { type: 'cachePoint', cachePoint: { type: 'default' } },
        ],
      }),
    ).resolves.toEqual([
      { type: 'text', text: 'base' },
      {
        type: 'text',
        text: 'task',
        cache_control: { type: 'ephemeral', ttl: '5m' },
      },
    ]);
  });

  it('keeps the TTL a cachePoint asks for', async () => {
    await expect(
      systemSent({
        tools: [],
        systemPrompt: [
          { type: 'text', text: 'task' },
          { type: 'cachePoint', cachePoint: { type: 'default', ttl: '1h' } },
        ],
      }),
    ).resolves.toEqual([
      {
        type: 'text',
        text: 'task',
        cache_control: { type: 'ephemeral', ttl: '1h' },
      },
    ]);
  });

  it('falls back to the thread when the live system prompt is only a cachePoint', async () => {
    await expect(
      systemSent({
        tools: [],
        systemPrompt: [{ type: 'cachePoint', cachePoint: { type: 'default' } }],
      }),
    ).resolves.toBe('prompt stored on the thread');
  });

  it('falls back to the thread-stored system message when state has none', async () => {
    await expect(systemSent({ tools: [] })).resolves.toBe(
      'prompt stored on the thread',
    );
  });

  it('falls back to the thread when state.systemPrompt is empty', async () => {
    await expect(systemSent({ tools: [], systemPrompt: '   ' })).resolves.toBe(
      'prompt stored on the thread',
    );
  });

  it('uses state.systemPrompt on a thread that never stored a system message', async () => {
    const redis = createMockRedis([
      { id: 'msg-1', message: { role: 'user', content: 'hello' } },
    ]);
    const { client } = createMockClient();
    const invoker = createAnthropicModelInvoker({
      redis: redis as never,
      client: client,
      model: 'claude-test',
      promptCache: false,
    });

    await invoker({
      threadId: 'thread-1',
      assistantMessageId: 'assistant-1',
      state: { tools: [], systemPrompt: 'prompt from initial state' } as never,
      agentName: 'Agent',
    });

    const params = client.messages.stream.mock.calls[0]?.[0] as
      | Anthropic.MessageCreateParams
      | undefined;
    expect(params?.system).toBe('prompt from initial state');
  });
});

describe('createAnthropicModelInvoker betas', () => {
  async function requestOptionsSent(betas?: readonly string[]) {
    const redis = createMockRedis([
      { id: 'msg-1', message: { role: 'user', content: 'hello' } },
    ]);
    const { client } = createMockClient();
    const invoker = createAnthropicModelInvoker({
      redis: redis as never,
      client: client,
      model: 'claude-test',
      ...(betas && { betas }),
    });

    await invoker({
      threadId: 'thread-1',
      assistantMessageId: 'assistant-1',
      state: { tools: [] } as never,
      agentName: 'Agent',
    });

    return client.messages.stream.mock.calls[0]?.[1] as
      | { headers?: Record<string, string> }
      | undefined;
  }

  it('sends every beta in one anthropic-beta header', async () => {
    const options = await requestOptionsSent([
      'mid-conversation-output-config-2026-07-01',
      'context-1m-2025-08-07',
    ]);

    expect(options?.headers).toEqual({
      'anthropic-beta':
        'mid-conversation-output-config-2026-07-01,context-1m-2025-08-07',
    });
  });

  it('sends no header when none are named', async () => {
    expect(await requestOptionsSent()).not.toHaveProperty('headers');
    expect(await requestOptionsSent([])).not.toHaveProperty('headers');
  });
});

describe('createAnthropicModelInvoker tool calls cut off by the output limit', () => {
  const toolUse = (id: string): Anthropic.Messages.ToolUseBlock => ({
    type: 'tool_use',
    id,
    name: 'Submit',
    input: {},
    caller: { type: 'direct' },
  });
  const text = (value: string): Anthropic.Messages.TextBlock => ({
    type: 'text',
    text: value,
    citations: null,
  });

  async function rawToolCallsFor(
    blocks: {
      block: Anthropic.Messages.ContentBlock;
      streamedInput?: string;
    }[],
    stopReason: Anthropic.Messages.StopReason,
  ) {
    const redis = createMockRedis([
      { id: 'msg-1', message: { role: 'user', content: 'hello' } },
    ]);
    const { client, stream } = createMockClient();
    const finalMessage =
      (await stream.finalMessage()) as Anthropic.Messages.Message;
    stream.finalMessage.mockResolvedValue({
      ...finalMessage,
      content: blocks.map(({ block }) => block),
      stop_reason: stopReason,
    });
    const events = blocks.flatMap(({ streamedInput }, index) =>
      streamedInput === undefined
        ? []
        : [
            {
              type: 'content_block_delta',
              index,
              delta: { type: 'input_json_delta', partial_json: streamedInput },
            },
          ],
    );
    client.messages.stream.mockReturnValue({
      ...stream,
      async *[Symbol.asyncIterator]() {
        yield* events;
      },
    });
    const invoker = createAnthropicModelInvoker({
      redis: redis as never,
      client: client,
      model: 'claude-test',
    });
    const response = await invoker({
      threadId: 'thread-1',
      assistantMessageId: 'assistant-1',
      state: { tools: [] } as never,
      agentName: 'Agent',
    });
    return response.rawToolCalls;
  }

  it('marks only the call the response was writing when it hit the limit', async () => {
    const calls = await rawToolCallsFor(
      [
        { block: toolUse('complete'), streamedInput: '{"rows":[{"a":1}]}' },
        { block: toolUse('cut-off'), streamedInput: '{"rows":[{"a":1},{"a":' },
      ],
      'max_tokens',
    );

    expect(calls.map((call) => [call.id, call.incomplete])).toEqual([
      ['complete', undefined],
      ['cut-off', true],
    ]);
  });

  it('marks nothing when the limit fell just as the last call finished', async () => {
    const calls = await rawToolCallsFor(
      [{ block: toolUse('complete'), streamedInput: '{"rows":[{"a":1}]}' }],
      'max_tokens',
    );

    expect(calls.map((call) => call.incomplete)).toEqual([undefined]);
  });

  it('marks nothing when the limit fell after the last call', async () => {
    const calls = await rawToolCallsFor(
      [
        { block: toolUse('complete'), streamedInput: '{}' },
        { block: text('and then') },
      ],
      'max_tokens',
    );

    expect(calls.map((call) => call.incomplete)).toEqual([undefined]);
  });

  it('marks nothing on a turn that ended on its own', async () => {
    const calls = await rawToolCallsFor(
      [{ block: toolUse('complete'), streamedInput: '{}' }],
      'tool_use',
    );

    expect(calls.map((call) => call.incomplete)).toEqual([undefined]);
  });
});

it('persists the model response inside the activity and replaces the prior attempt on retry', async () => {
  const redis = createFakeRedis();
  const thread = createThreadManager<{ id: string; createdAt?: string }>({
    redis,
    threadId: 'thread',
    idOf: (m) => m.id,
  });
  await thread.initialize();
  await redis.rPush(
    'messages:thread:thread',
    JSON.stringify({ id: 'user', message: { role: 'user', content: 'hello' } }),
  );

  const { client } = createMockClient();
  const invoke = createAnthropicModelInvoker({
    redis: redis,
    client: client,
    model: 'claude-test',
  });
  const config = {
    threadId: 'thread',
    assistantMessageId: 'assistant',
    agentName: 'Agent',
    state: { tools: [] } as never,
  };
  const first = await invoke(config);
  expect(first.resultAppended).toBe(true);
  expect(first.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  const second = await invoke(config);
  const loaded = await thread.load();
  expect(loaded.map((m) => m.id)).toEqual(['user', 'assistant']);
  expect(loaded[1]?.createdAt).toBe(second.createdAt);
  expect(client.messages.stream).toHaveBeenCalledTimes(2);
});

describe('createAnthropicModelInvoker strict tools', () => {
  it('sends a strict tool flagged, in the schema subset the grammar compiles', async () => {
    const schema = z.toJSONSchema(
      z.object({
        values: z.array(
          z.discriminatedUnion('type', [
            z.object({
              type: z.literal('cell'),
              dataType: z.enum(['STRING', 'NUMBER']),
              row: z.number().int(),
            }),
            z.object({ type: z.literal('sheet') }),
          ]),
        ),
      }),
    ) as Record<string, unknown>;
    const redis = createMockRedis([
      { id: 'msg-1', message: { role: 'user', content: 'hello' } },
    ]);
    const { client } = createMockClient();
    const invoker = createAnthropicModelInvoker({
      redis: redis as never,
      client: client,
      model: 'claude-test',
      promptCache: false,
    });

    await invoker({
      threadId: 'thread-1',
      assistantMessageId: 'assistant-1',
      state: {
        tools: [
          { name: 'Strict', description: 'strict', schema, strict: true },
          { name: 'Loose', description: 'loose', schema },
        ],
      } as never,
      agentName: 'Agent',
    });

    const params = client.messages.stream.mock.calls[0]?.[0] as
      | Anthropic.MessageCreateParams
      | undefined;
    expect(params?.tools).toEqual([
      {
        name: 'Strict',
        description: 'strict',
        strict: true,
        input_schema: {
          type: 'object',
          properties: {
            values: {
              type: 'array',
              items: {
                anyOf: [
                  {
                    type: 'object',
                    properties: {
                      type: { type: 'string', const: 'cell' },
                      dataType: { type: 'string', enum: ['STRING', 'NUMBER'] },
                      row: { type: 'integer' },
                    },
                    additionalProperties: false,
                    required: ['type', 'dataType', 'row'],
                  },
                  {
                    type: 'object',
                    properties: { type: { type: 'string', const: 'sheet' } },
                    additionalProperties: false,
                    required: ['type'],
                  },
                ],
              },
            },
          },
          additionalProperties: false,
          required: ['values'],
        },
      },
      { name: 'Loose', description: 'loose', input_schema: schema },
    ]);
  });
});

describe('createAnthropicModelInvoker context management', () => {
  const compaction = {
    type: 'compaction',
    content: 'Summary of the earlier work.',
    encrypted_content: null,
  };

  function createBetaClient() {
    const { client, stream } = createMockClient();
    const betaMessage = {
      id: 'msg-response',
      type: 'message',
      role: 'assistant',
      model: 'claude-test',
      content: [compaction, { type: 'text', text: 'ok', citations: null }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      context_management: {
        applied_edits: [
          {
            type: 'clear_tool_uses_20250919',
            cleared_input_tokens: 900,
            cleared_tool_uses: 3,
          },
        ],
      },
      usage: {
        input_tokens: 40,
        output_tokens: 10,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 2000,
        cache_creation: null,
        iterations: [
          {
            type: 'compaction',
            input_tokens: 180_000,
            output_tokens: 3_000,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation: null,
          },
          {
            type: 'message',
            input_tokens: 40,
            output_tokens: 10,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 2000,
            cache_creation: null,
          },
        ],
      },
    };
    const betaStream = {
      async *[Symbol.asyncIterator]() {
        // No stream events: the response comes from `finalMessage`.
      },
      finalMessage: vi.fn().mockResolvedValue(betaMessage),
    };
    const beta = { messages: { stream: vi.fn().mockReturnValue(betaStream) } };
    return { client: { ...client, beta }, gaStream: stream, beta };
  }

  async function invokeWith(
    client: unknown,
    redis: unknown = createMockRedis([
      { id: 'msg-1', message: { role: 'user', content: 'hello' } },
    ]),
  ) {
    return createAnthropicModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'claude-test',
      betas: ['context-1m-2025-08-07'],
      contextManagement: {
        edits: [
          { type: 'clear_tool_uses_20250919' },
          { type: 'compact_20260112' },
        ],
      },
    })({
      threadId: 'thread',
      assistantMessageId: 'assistant',
      state: { tools: [] } as never,
      agentName: 'Agent',
    });
  }

  it('calls the beta API with context_management and the betas its edits need', async () => {
    const { client, beta } = createBetaClient();

    await invokeWith(client);

    expect(client.messages.stream).not.toHaveBeenCalled();
    const [[params, options]] = beta.messages.stream.mock.calls;
    expect(params.context_management).toEqual({
      edits: [
        { type: 'clear_tool_uses_20250919' },
        { type: 'compact_20260112' },
      ],
    });
    expect(options.headers).toEqual({
      'anthropic-beta':
        'context-1m-2025-08-07,context-management-2025-06-27,compact-2026-01-12',
    });
  });

  it('counts the compaction in usage, but not in the prompt the answer saw', async () => {
    const { client } = createBetaClient();

    const { usage } = await invokeWith(client);

    expect(usage).toMatchObject({
      inputTokens: 180_040,
      outputTokens: 3_010,
      cachedReadTokens: 2000,
      promptTokens: 2040,
    });
  });

  it('stores the compaction block verbatim and the edits beside the message', async () => {
    const redis = createFakeRedis();
    const thread = createThreadManager<StoredMessage>({
      redis,
      threadId: 'thread',
      idOf: (m) => m.id,
    });
    await thread.initialize();
    await redis.rPush(
      'messages:thread:thread',
      JSON.stringify({
        id: 'user',
        message: { role: 'user', content: 'hello' },
      }),
    );
    const { client } = createBetaClient();

    await invokeWith(client, redis);

    const stored = (await thread.load()).find((m) => m.id === 'assistant');
    expect(stored?.message.content).toEqual([
      compaction,
      { type: 'text', text: 'ok', citations: null },
    ]);
    expect(stored?.contextManagement?.applied_edits).toHaveLength(1);
  });

  it('refuses a client without the beta Messages API when the invoker is made', () => {
    const { client } = createMockClient();

    expect(() =>
      createAnthropicModelInvoker({
        redis: createMockRedis([]) as never,
        client: client,
        model: 'claude-test',
        contextManagement: { edits: [{ type: 'compact_20260112' }] },
      }),
    ).toThrow('beta Messages API');
  });
});
