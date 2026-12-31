import { LlmSemanticsInvalid } from '../../../shared/errors/index.ts';

import * as activity from '../../../lib/activity.ts';
import type { AgentResponse } from '../../../lib/model/index.ts';
import { THREAD_TTL_SECONDS } from '../../../lib/thread/keys.ts';
import { createThreadManager } from '../../../lib/thread/manager.ts';
import { createFakeRedis } from '../../../lib/thread/test-utils.ts';
import { contextTokens } from '../../../lib/usage.ts';
import {
  createGoogleGenAiModelInvoker,
  geminiCachedPrefixFingerprint,
} from './model-invoker.ts';
import type { StoredContent } from './thread-manager.ts';

import {
  type Content,
  FunctionCallingConfigMode,
  type GenerateContentConfig,
  type GenerateContentResponse,
  type Part,
} from '@google/genai';
import { ApplicationFailure, CancelledFailure } from '@temporalio/common';
import { afterEach, describe, expect, it, vi } from 'vitest';

const textReply: Part[] = [{ text: 'ok' }];

function createMockRedis(
  stored: StoredContent[],
  extra?: Record<string, string>,
) {
  return {
    exists: vi.fn().mockResolvedValue(1),
    lRange: vi.fn().mockResolvedValue(stored.map((m) => JSON.stringify(m))),
    lTrim: vi.fn().mockResolvedValue('OK'),
    get: vi
      .fn()
      .mockImplementation((key: string) =>
        Promise.resolve(extra?.[key] ?? null),
      ),
    del: vi.fn().mockResolvedValue(1),
    set: vi.fn().mockResolvedValue('OK'),
    rPush: vi.fn().mockResolvedValue(1),
    expire: vi.fn().mockResolvedValue(1),
    eval: vi.fn().mockResolvedValue(1),
  };
}

function createMockClient(parts: Part[] = textReply) {
  const chunk: Partial<GenerateContentResponse> = {
    candidates: [{ content: { role: 'model', parts } }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  };
  return {
    vertexai: true,
    models: {
      generateContentStream: vi.fn().mockResolvedValue({
        async *[Symbol.asyncIterator]() {
          yield chunk;
        },
      }),
      countTokens: vi.fn().mockResolvedValue({ totalTokens: 8192 }),
    },
    caches: {
      create: vi.fn().mockResolvedValue({ name: 'cached-content-ref' }),
    },
  };
}

const defaultStored: StoredContent[] = [
  {
    id: 'msg-1',
    content: { role: 'user', parts: [{ text: 'classify these files' }] },
  },
];

const invokerConfig = {
  threadId: 'thread-1',
  assistantMessageId: 'assistant-1',
  state: { tools: [] } as never,
  agentName: 'TestAgent',
};

function invoke(parts: Part[]): Promise<AgentResponse<Content>> {
  const redis = createMockRedis(defaultStored);
  const client = createMockClient(parts);

  const invoker = createGoogleGenAiModelInvoker({
    redis: redis as never,
    client: client as never,
    model: 'gemini-2.5-flash',
  });

  return invoker(invokerConfig);
}

describe('Google GenAI model invoker — usage', () => {
  it('normalizes the counts and keys them by provider and served model', async () => {
    const client = createMockClient();
    client.models.generateContentStream.mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        yield {
          candidates: [{ content: { role: 'model', parts: textReply } }],
          modelVersion: 'gemini-2.5-flash-001',
          usageMetadata: {
            // Includes the 60 cached tokens; tool results come on top.
            promptTokenCount: 100,
            cachedContentTokenCount: 60,
            toolUsePromptTokenCount: 7,
            // Excludes the 30 thought tokens, which are billed as output.
            candidatesTokenCount: 20,
            thoughtsTokenCount: 30,
          },
        };
      },
    });

    const result = await createGoogleGenAiModelInvoker({
      redis: createMockRedis(defaultStored) as never,
      client: client as never,
      model: 'gemini-2.5-flash',
    })(invokerConfig);

    expect(result.model).toBe('vertex:gemini-2.5-flash-001');
    expect(result.usage).toEqual({
      inputTokens: 47,
      outputTokens: 50,
      cachedReadTokens: 60,
      reasonTokens: 30,
      promptTokens: 107,
    });
  });
});

describe('Google GenAI model invoker — answer schema', () => {
  const verdict = {
    type: 'object',
    properties: { passed: { type: 'boolean' } },
    required: ['passed'],
  };
  const tool = {
    name: 'inspect',
    description: 'inspects a file',
    schema: { type: 'object', properties: {} },
  };

  async function streamConfig(tools: unknown[]) {
    const client = createMockClient();
    await createGoogleGenAiModelInvoker({
      redis: createMockRedis(defaultStored) as never,
      client: client as never,
      model: 'gemini-2.5-flash',
    })({
      ...invokerConfig,
      state: { tools, outputFormat: verdict } as never,
    });
    return client.models.generateContentStream.mock.calls[0]?.[0].config;
  }

  it('constrains the answer to the schema when no tool is declared', async () => {
    const config = await streamConfig([]);

    expect(config.responseMimeType).toBe('application/json');
    expect(config.responseJsonSchema).toEqual(verdict);
    expect(config.systemInstruction).toBeUndefined();
  });

  it('asks for the schema in the system instruction when tools are declared', async () => {
    const config = await streamConfig([tool]);

    expect(config.responseJsonSchema).toBeUndefined();
    expect(config.systemInstruction).toEqual([
      { text: expect.stringContaining(JSON.stringify(verdict)) },
    ]);
  });
});

describe('Google GenAI model invoker — function call IDs', () => {
  it('generates unique IDs across multiple function calls', async () => {
    const parts: Part[] = Array.from({ length: 5 }, (_, i) => ({
      functionCall: { name: 'inspect', args: { index: i } },
    }));

    const result = await invoke(parts);

    const ids = result.rawToolCalls.map((tc) => tc.id);
    expect(new Set(ids).size).toBe(5);
  });

  it('matches IDs between message parts and rawToolCalls', async () => {
    const result = await invoke([
      { functionCall: { name: 'toolA', args: {} } },
      { functionCall: { name: 'toolB', args: {} } },
    ]);

    const partIds = result.message.parts
      ?.filter((p) => p.functionCall)
      .map((p) => p.functionCall?.id);
    const rawIds = result.rawToolCalls.map((tc) => tc.id);

    expect(partIds).toEqual(rawIds);
  });

  it('keeps an existing ID and assigns a fresh one to a part without', async () => {
    const result = await invoke([
      { functionCall: { id: 'existing-id', name: 'toolA', args: {} } },
      { functionCall: { name: 'toolB', args: {} } },
      { text: 'some reasoning text' },
    ]);

    expect(result.rawToolCalls).toHaveLength(2);
    expect(result.rawToolCalls[0]?.id).toBe('existing-id');
    expect(result.rawToolCalls[1]?.id).toBeDefined();
    expect(result.rawToolCalls[1]?.id).not.toBe('');
    expect(result.rawToolCalls[1]?.id).not.toBe('existing-id');
  });
});

describe('Google GenAI model invoker — context caching', () => {
  const cacheKey = 'messages:gemini-cache:gemini-2.5-flash:thread:thread-1';

  /** Alternating roles, so `mergeConsecutiveContents` leaves the count alone.
   *  The first message carries an image, as an image thread's does. */
  function thread(messageCount: number): StoredContent[] {
    return Array.from({ length: messageCount }, (_, i) => ({
      id: `msg-${i + 1}`,
      content: {
        role: i % 2 === 0 ? 'user' : 'model',
        parts:
          i === 0
            ? [{ inlineData: { data: 'base64img', mimeType: 'image/png' } }]
            : [{ text: `message ${i + 1}` }],
      },
    }));
  }

  function cacheEntryWrite(redis: ReturnType<typeof createMockRedis>) {
    return redis.set.mock.calls.find((c: string[]) => c[0] === cacheKey);
  }

  function prefixRecord(
    length: number,
    stored: StoredContent[],
    extras?: {
      name?: string;
      systemInstruction?: GenerateContentConfig['systemInstruction'];
      tools?: GenerateContentConfig['tools'];
      toolConfig?: GenerateContentConfig['toolConfig'];
    },
  ) {
    const contents = stored
      .filter((m) => m.content.role !== 'system')
      .slice(0, length)
      .map((m) => m.content);
    return JSON.stringify({
      ...(extras?.name ? { name: extras.name } : {}),
      length,
      fingerprint: geminiCachedPrefixFingerprint({
        contents,
        ...(extras?.systemInstruction
          ? { systemInstruction: extras.systemInstruction }
          : {}),
        ...(extras?.tools ? { tools: extras.tools } : {}),
        ...(extras?.toolConfig ? { toolConfig: extras.toolConfig } : {}),
      }),
    });
  }

  it('caches the prefix and sends only the messages after it', async () => {
    const redis = createMockRedis(thread(6));
    const client = createMockClient();

    const invoker = createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 4 },
    });

    await invoker(invokerConfig);

    expect(client.caches.create).toHaveBeenCalledOnce();
    const cacheCall = client.caches.create.mock.calls[0]?.[0];
    expect(cacheCall.model).toBe('gemini-2.5-flash');
    expect(cacheCall.config.contents).toHaveLength(4);
    expect(cacheCall.config.ttl).toBe('300s');

    const streamCall = client.models.generateContentStream.mock.calls[0]?.[0];
    expect(streamCall.contents).toHaveLength(2);
    expect(streamCall.config.cachedContent).toBe('cached-content-ref');
    expect(streamCall.config.systemInstruction).toBeUndefined();
    expect(streamCall.config.tools).toBeUndefined();

    expect(cacheEntryWrite(redis)?.[1]).toBe(
      prefixRecord(4, thread(6), { name: 'cached-content-ref' }),
    );
    expect(cacheEntryWrite(redis)?.[2]).toEqual({ EX: 295 });
  });

  it('leaves a prefix below the token floor inline and records the attempt', async () => {
    const redis = createMockRedis(thread(6));
    const client = createMockClient();
    client.models.countTokens.mockResolvedValue({ totalTokens: 3089 });

    const invoker = createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 4 },
    });

    const result = await invoker(invokerConfig);

    expect(client.caches.create).not.toHaveBeenCalled();
    const streamCall = client.models.generateContentStream.mock.calls[0]?.[0];
    expect(streamCall.contents).toHaveLength(6);
    expect(streamCall.config.cachedContent).toBeUndefined();
    expect(result.usage?.cachedWriteTokens).toBeUndefined();

    expect(cacheEntryWrite(redis)?.[1]).toBe(prefixRecord(4, thread(6)));
  });

  /**
   * Bodies `caches.create` returned in production. The token count had already
   * cleared the floor; the cache endpoint refused anyway.
   */
  const cacheRefusals = [
    {
      name: 'sends the prefix inline when the cached content exceeds the data size limit',
      body: '{"error":{"code":400,"message":"The cached content exceeds the data size limit. Please upload the cached content to GCS and specify via file_uri in `Part`.","status":"INVALID_ARGUMENT"}}',
    },
    {
      name: 'sends the prefix inline when the cache endpoint counts the prefix under its token floor',
      body: '{"error":{"code":400,"message":"The cached content is of 3896 tokens. The minimum token count to start explicit caching is 4096.","status":"INVALID_ARGUMENT"}}',
    },
  ] as const;

  it.each(cacheRefusals)('$name', async ({ body }) => {
    const redis = createMockRedis(thread(6));
    const client = createMockClient();
    client.caches.create.mockRejectedValue(
      Object.assign(new Error(body), { name: 'ApiError', status: 400 }),
    );

    const result = await createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 4 },
    })(invokerConfig);

    const streamCall = client.models.generateContentStream.mock.calls[0]?.[0];
    expect(streamCall.contents).toHaveLength(6);
    expect(streamCall.config.cachedContent).toBeUndefined();
    expect(result.usage?.cachedWriteTokens).toBeUndefined();
    expect(cacheEntryWrite(redis)?.[1]).toBe(prefixRecord(4, thread(6)));
  });

  it('throws when cache creation rejects an argument other than the prefix size', async () => {
    const redis = createMockRedis(thread(6));
    const client = createMockClient();
    const body =
      '{"error":{"code":400,"message":"Unsupported MIME type.","status":"INVALID_ARGUMENT"}}';
    client.caches.create.mockRejectedValue(
      Object.assign(new Error(body), { name: 'ApiError', status: 400 }),
    );

    await expect(
      createGoogleGenAiModelInvoker({
        redis: redis as never,
        client: client as never,
        model: 'gemini-2.5-flash',
        cache: { splitIndex: 4 },
      })(invokerConfig),
    ).rejects.toThrow(body);
    expect(client.models.generateContentStream).not.toHaveBeenCalled();
    expect(cacheEntryWrite(redis)).toBeUndefined();
  });

  it('discards a cached prefix longer than the thread a rewind left behind', async () => {
    const redis = createMockRedis(thread(6), {
      [cacheKey]: prefixRecord(10, thread(10), {
        name: 'cachedContents/stale',
      }),
    });
    const client = createMockClient();

    const invoker = createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 4 },
    });

    await invoker(invokerConfig);

    const streamCall = client.models.generateContentStream.mock.calls[0]?.[0];
    expect(streamCall.config.cachedContent).toBe('cached-content-ref');
    expect(streamCall.contents).toHaveLength(2);
  });

  it('discards a same-length prefix whose messages a rewind replaced', async () => {
    const current = thread(6);
    const prior = thread(6).map((msg, i) =>
      i < 4
        ? {
            ...msg,
            content: {
              ...msg.content,
              parts: [{ text: `rewound ${i + 1}` }],
            },
          }
        : msg,
    );
    const redis = createMockRedis(current, {
      [cacheKey]: prefixRecord(4, prior, { name: 'cachedContents/stale' }),
    });
    const client = createMockClient();

    const invoker = createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 4 },
    });

    await invoker(invokerConfig);

    expect(client.caches.create).toHaveBeenCalledOnce();
    const streamCall = client.models.generateContentStream.mock.calls[0]?.[0];
    expect(streamCall.config.cachedContent).toBe('cached-content-ref');
    expect(cacheEntryWrite(redis)?.[1]).toBe(
      prefixRecord(4, current, { name: 'cached-content-ref' }),
    );
  });

  it('recaches when enabled tools change while the prefix length is unchanged', async () => {
    const stored = thread(8);
    const redis = createMockRedis(stored, {
      [cacheKey]: prefixRecord(6, stored, {
        name: 'cachedContents/stale-tools',
      }),
    });
    const client = createMockClient();
    const tools = [
      {
        name: 'lookupFile',
        description: 'look up a file',
        schema: { type: 'object', properties: {} },
      },
    ];
    const geminiTools = [
      {
        functionDeclarations: [
          {
            name: 'lookupFile',
            description: 'look up a file',
            parametersJsonSchema: { type: 'object', properties: {} },
          },
        ],
      },
    ];

    const invoker = createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 6 },
    });

    await invoker({
      ...invokerConfig,
      state: { tools } as never,
    });

    expect(client.caches.create).toHaveBeenCalledOnce();
    const cacheCall = client.caches.create.mock.calls[0]?.[0];
    expect(cacheCall.config.tools).toEqual(geminiTools);
    const streamCall = client.models.generateContentStream.mock.calls[0]?.[0];
    expect(streamCall.config.cachedContent).toBe('cached-content-ref');
    expect(streamCall.config.tools).toBeUndefined();
    expect(cacheEntryWrite(redis)?.[1]).toBe(
      prefixRecord(6, stored, {
        name: 'cached-content-ref',
        tools: geminiTools,
      }),
    );
  });

  it('ignores a legacy cache pointer that has no fingerprint', async () => {
    const redis = createMockRedis(thread(8), {
      [cacheKey]: JSON.stringify({
        name: 'cachedContents/legacy',
        length: 6,
      }),
    });
    const client = createMockClient();

    const invoker = createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 6 },
    });

    await invoker(invokerConfig);

    expect(client.caches.create).toHaveBeenCalledOnce();
    const streamCall = client.models.generateContentStream.mock.calls[0]?.[0];
    expect(streamCall.config.cachedContent).toBe('cached-content-ref');
  });

  it('honours minTokens and ttlSeconds', async () => {
    const redis = createMockRedis(thread(8));
    const client = createMockClient();
    client.models.countTokens.mockResolvedValue({ totalTokens: 2000 });

    const invoker = createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 4, minTokens: 1000, ttlSeconds: 600 },
    });

    await invoker(invokerConfig);

    expect(client.models.countTokens.mock.calls[0]?.[0].contents).toHaveLength(
      4,
    );
    const cacheCall = client.caches.create.mock.calls[0]?.[0];
    expect(cacheCall.config.contents).toHaveLength(4);
    expect(cacheCall.config.ttl).toBe('600s');
    expect(cacheEntryWrite(redis)?.[2]).toEqual({ EX: 595 });
  });

  it('ends the cached prefix on a function call rather than on its response', async () => {
    const stored: StoredContent[] = [
      { id: 'msg-1', content: { role: 'user', parts: [{ text: 'task' }] } },
      ...[1, 2, 3].flatMap((n): StoredContent[] => [
        {
          id: `call-${n}`,
          content: {
            role: 'model',
            parts: [{ functionCall: { id: `fc-${n}`, name: 'capture' } }],
          },
        },
        {
          id: `response-${n}`,
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: `fc-${n}`,
                  name: 'capture',
                  response: { output: 'ok' },
                },
              },
            ],
          },
        },
      ]),
    ];
    const redis = createMockRedis(stored);
    const client = createMockClient();

    const invoker = createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 5 },
    });

    await invoker(invokerConfig);

    const cached: Content[] =
      client.caches.create.mock.calls[0]?.[0].config.contents;
    expect(cached).toHaveLength(4);
    expect(cached[cached.length - 1]?.parts?.[0]?.functionCall?.id).toBe(
      'fc-2',
    );
    const streamCall = client.models.generateContentStream.mock.calls[0]?.[0];
    expect(streamCall.contents).toHaveLength(3);
  });

  it('sends everything inline when no cache config is given', async () => {
    const redis = createMockRedis(thread(6));
    const client = createMockClient();

    const invoker = createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
    });

    await invoker(invokerConfig);

    expect(client.models.countTokens).not.toHaveBeenCalled();
    expect(client.caches.create).not.toHaveBeenCalled();
    const streamCall = client.models.generateContentStream.mock.calls[0]?.[0];
    expect(streamCall.contents).toHaveLength(6);
  });

  it('moves toolConfig into cache and clears it from live request', async () => {
    const redis = createMockRedis(thread(6));
    const client = createMockClient();

    const toolConfig = {
      functionCallingConfig: { mode: FunctionCallingConfigMode.ANY },
    };

    const invoker = createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 4 },
      config: { toolConfig },
    });

    await invoker(invokerConfig);

    const cacheCall = client.caches.create.mock.calls[0]?.[0];
    expect(cacheCall.config.toolConfig).toEqual(toolConfig);

    const streamCall = client.models.generateContentStream.mock.calls[0]?.[0];
    expect(streamCall.config.toolConfig).toBeUndefined();
  });

  it('counts the cached systemInstruction and tools on Vertex but not on the Developer API', async () => {
    const withSystem: StoredContent[] = [
      { id: 'sys', content: { role: 'system', parts: [{ text: 'be terse' }] } },
      ...thread(6),
    ];

    const vertex = createMockClient();
    await createGoogleGenAiModelInvoker({
      redis: createMockRedis(withSystem) as never,
      client: vertex as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 4 },
    })(invokerConfig);

    expect(
      vertex.models.countTokens.mock.calls[0]?.[0].config.systemInstruction,
    ).toEqual([{ text: 'be terse' }]);

    const developer = createMockClient();
    developer.vertexai = false;
    await createGoogleGenAiModelInvoker({
      redis: createMockRedis(withSystem) as never,
      client: developer as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 4 },
    })(invokerConfig);

    const config = developer.models.countTokens.mock.calls[0]?.[0].config;
    expect(config.systemInstruction).toBeUndefined();
    expect(config.tools).toBeUndefined();
    // The cache still carries it; only the measurement leaves it out.
    expect(
      developer.caches.create.mock.calls[0]?.[0].config.systemInstruction,
    ).toEqual([{ text: 'be terse' }]);
  });

  it('measures and caches the first splitIndex messages', async () => {
    const redis = createMockRedis(thread(6));
    const client = createMockClient();

    const invoker = createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 1 },
    });

    await invoker(invokerConfig);

    expect(client.models.countTokens.mock.calls[0]?.[0].contents).toHaveLength(
      1,
    );
    expect(
      client.caches.create.mock.calls[0]?.[0].config.contents,
    ).toHaveLength(1);
    const streamCall = client.models.generateContentStream.mock.calls[0]?.[0];
    expect(streamCall.config.cachedContent).toBe('cached-content-ref');
    expect(streamCall.contents).toHaveLength(5);
    expect(cacheEntryWrite(redis)?.[1]).toBe(
      prefixRecord(1, thread(6), { name: 'cached-content-ref' }),
    );
  });

  it('reuses the prefix rather than re-caching as the thread grows', async () => {
    const redis = createMockRedis(thread(12), {
      [cacheKey]: prefixRecord(1, thread(12), {
        name: 'cachedContents/existing',
      }),
    });
    const client = createMockClient();

    const invoker = createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 1 },
    });

    await invoker(invokerConfig);

    expect(client.models.countTokens).not.toHaveBeenCalled();
    expect(client.caches.create).not.toHaveBeenCalled();
    const streamCall = client.models.generateContentStream.mock.calls[0]?.[0];
    expect(streamCall.config.cachedContent).toBe('cachedContents/existing');
    expect(streamCall.contents).toHaveLength(11);
  });

  it('leaves a prefix below the token floor inline, without re-measuring it', async () => {
    const belowFloor = createMockClient();
    belowFloor.models.countTokens.mockResolvedValue({ totalTokens: 3089 });
    const redis = createMockRedis(thread(3));

    await createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: belowFloor as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 1 },
    })(invokerConfig);

    expect(belowFloor.caches.create).not.toHaveBeenCalled();
    expect(
      belowFloor.models.generateContentStream.mock.calls[0]?.[0].contents,
    ).toHaveLength(3);
    expect(cacheEntryWrite(redis)?.[1]).toBe(prefixRecord(1, thread(3)));

    const next = createMockClient();
    await createGoogleGenAiModelInvoker({
      redis: createMockRedis(thread(9), {
        [cacheKey]: prefixRecord(1, thread(9)),
      }) as never,
      client: next as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 1 },
    })(invokerConfig);

    expect(next.models.countTokens).not.toHaveBeenCalled();
    expect(next.caches.create).not.toHaveBeenCalled();
  });

  it('caches nothing while the thread is no longer than its splitIndex', async () => {
    const redis = createMockRedis(thread(2));
    const client = createMockClient();

    const invoker = createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 2 },
    });

    await invoker(invokerConfig);

    expect(client.models.countTokens).not.toHaveBeenCalled();
    expect(client.caches.create).not.toHaveBeenCalled();
    const streamCall = client.models.generateContentStream.mock.calls[0]?.[0];
    expect(streamCall.contents).toHaveLength(2);
    expect(streamCall.config.cachedContent).toBeUndefined();
  });

  it('reports cachedWriteTokens from cache creation', async () => {
    const redis = createMockRedis(thread(6));
    const client = createMockClient();
    client.caches.create.mockResolvedValue({
      name: 'cached-content-ref',
      usageMetadata: { totalTokenCount: 4200 },
    });

    const invoker = createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 4 },
    });

    const result = await invoker(invokerConfig);

    expect(result.usage?.cachedWriteTokens).toBe(4200);
  });

  it('counts the cache it creates once in the thread length', async () => {
    const client = createMockClient();
    client.caches.create.mockResolvedValue({
      name: 'cached-content-ref',
      usageMetadata: { totalTokenCount: 4200 },
    });
    client.models.generateContentStream.mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        yield {
          candidates: [{ content: { role: 'model', parts: textReply } }],
          // The call reads the cache it just created.
          usageMetadata: {
            promptTokenCount: 5000,
            cachedContentTokenCount: 4200,
            candidatesTokenCount: 10,
          },
        };
      },
    });

    const result = await createGoogleGenAiModelInvoker({
      redis: createMockRedis(thread(6)) as never,
      client: client as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 4 },
    })(invokerConfig);

    expect(result.usage).toMatchObject({
      inputTokens: 800,
      cachedWriteTokens: 4200,
      cachedReadTokens: 4200,
    });
    expect(contextTokens(result.usage ?? {})).toBe(5000);
  });

  it('records the cache it created when saving the pointer fails', async () => {
    const recordBilledUsage = vi
      .spyOn(activity, 'recordBilledUsage')
      .mockImplementation(() => undefined);
    const redis = createMockRedis(thread(6));
    redis.set.mockRejectedValueOnce(new Error('redis unavailable'));
    const client = createMockClient();
    client.caches.create.mockResolvedValue({
      name: 'cached-content-ref',
      usageMetadata: { totalTokenCount: 4200 },
    });

    const invoker = createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 4 },
    });

    await expect(invoker(invokerConfig)).rejects.toThrow('redis unavailable');
    expect(client.models.generateContentStream).not.toHaveBeenCalled();
    expect(recordBilledUsage).toHaveBeenCalledWith('vertex:gemini-2.5-flash', {
      cachedWriteTokens: 4200,
    });
    recordBilledUsage.mockRestore();
  });
});

describe('Google GenAI model invoker — resolveContents', () => {
  const reference: Part = {
    fileData: { fileUri: 'ref://file-1', mimeType: 'video/mp4' },
  };
  const fileMessage: Content = { role: 'user', parts: [reference] };
  const answer: Content = { role: 'model', parts: [{ text: 'a1' }] };
  const followUp: Content = { role: 'user', parts: [{ text: 'q2' }] };
  const stored: StoredContent[] = [
    { id: 'msg-1', content: fileMessage },
    { id: 'msg-2', content: answer },
    { id: 'msg-3', content: followUp },
  ];
  const cacheKey = 'messages:gemini-cache:gemini-2.5-flash:thread:thread-1';

  /** A different resolution on every call, as a short-lived URL would be. */
  function changingResolver() {
    let call = 0;
    return vi.fn(async (contents: Content[]) => {
      call++;
      return contents.map((content) => ({
        ...content,
        parts: content.parts?.map((part) =>
          part.fileData?.fileUri === 'ref://file-1'
            ? {
                fileData: {
                  fileUri: `https://resolved/${call}`,
                  mimeType: 'video/mp4',
                },
              }
            : part,
        ),
      }));
    });
  }

  it('sends and caches the resolved contents while fingerprinting the stored ones', async () => {
    const redis = createMockRedis(stored);
    const client = createMockClient();
    const resolveContents = changingResolver();

    await createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 1 },
      resolveContents,
    })(invokerConfig);

    const cached = client.caches.create.mock.calls[0]?.[0].config.contents;
    expect(cached[0].parts[0].fileData.fileUri).toBe('https://resolved/1');
    const written = redis.set.mock.calls.find(
      (c: string[]) => c[0] === cacheKey,
    )?.[1];
    expect(JSON.parse(written).fingerprint).toBe(
      geminiCachedPrefixFingerprint({ contents: [fileMessage] }),
    );
  });

  it('reuses the cached prefix when the reference resolves to a new URL', async () => {
    const record = JSON.stringify({
      name: 'cached-content-ref',
      length: 1,
      fingerprint: geminiCachedPrefixFingerprint({
        contents: [fileMessage],
      }),
    });
    const redis = createMockRedis(stored, { [cacheKey]: record });
    const client = createMockClient();
    const resolveContents = changingResolver();

    await createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
      cache: { splitIndex: 1 },
      resolveContents,
    })(invokerConfig);

    expect(client.caches.create).not.toHaveBeenCalled();
    const streamCall = client.models.generateContentStream.mock.calls[0]?.[0];
    expect(streamCall.config.cachedContent).toBe('cached-content-ref');
    expect(streamCall.contents).toEqual([answer, followUp]);
    // The cached file message is not resolved (downloaded) again.
    const resolvedMessages = resolveContents.mock.calls.flatMap(([c]) => c);
    expect(resolvedMessages).not.toContainEqual(fileMessage);
  });

  it('sends the resolved contents when nothing is cached', async () => {
    const redis = createMockRedis(stored.slice(0, 1));
    const client = createMockClient();

    await createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
      resolveContents: changingResolver(),
    })(invokerConfig);

    const streamCall = client.models.generateContentStream.mock.calls[0]?.[0];
    expect(streamCall.contents[0].parts[0].fileData.fileUri).toBe(
      'https://resolved/1',
    );
  });

  it('rejects a resolver that changes the message count', async () => {
    const redis = createMockRedis(stored);
    const client = createMockClient();

    await expect(
      createGoogleGenAiModelInvoker({
        redis: redis as never,
        client: client as never,
        model: 'gemini-2.5-flash',
        resolveContents: async (contents) => contents.slice(1),
      })(invokerConfig),
    ).rejects.toThrow('resolveContents returned 2 messages for 3');
    expect(client.models.generateContentStream).not.toHaveBeenCalled();
  });
});

describe('Google GenAI model invoker — checkResponse', () => {
  it('throws the returned failure in place of the answer', async () => {
    const checkResponse = vi.fn(() => new LlmSemanticsInvalid('no video'));
    const invoker = createGoogleGenAiModelInvoker({
      redis: createMockRedis(defaultStored) as never,
      client: createMockClient() as never,
      model: 'gemini-2.5-flash',
      checkResponse,
    });

    const error = await invoker(invokerConfig).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApplicationFailure);
    expect((error as ApplicationFailure).type).toBe('llm.semantics_invalid');
    expect(checkResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
      }),
    );
  });

  it('returns the answer when the check passes', async () => {
    const result = await createGoogleGenAiModelInvoker({
      redis: createMockRedis(defaultStored) as never,
      client: createMockClient() as never,
      model: 'gemini-2.5-flash',
      checkResponse: () => undefined,
    })(invokerConfig);

    expect(result.message.parts).toEqual(textReply);
  });
});

describe('Google GenAI model invoker — thread TTL', () => {
  // A thread whose tail is a prior attempt's assistant message stored
  // under `assistant-1`, so the invoker's `truncateFromId(assistant-1)`
  // trims it and re-stamps the surviving list key's TTL.
  const retriedThread: StoredContent[] = [
    { id: 'msg-1', content: { role: 'user', parts: [{ text: 'hi' }] } },
    {
      id: 'assistant-1',
      content: { role: 'model', parts: [{ text: 'prior attempt' }] },
    },
  ];
  const listKey = 'messages:thread:thread-1';

  it('re-stamps trimmed hot keys at the configured ttlSeconds', async () => {
    const redis = createMockRedis(retriedThread);
    const client = createMockClient();

    const invoker = createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
      ttlSeconds: 3600,
    });

    await invoker(invokerConfig);

    expect(redis.lTrim).toHaveBeenCalledWith(listKey, 0, 0);
    expect(redis.expire).toHaveBeenCalledWith(listKey, 3600);
    expect(redis.expire).not.toHaveBeenCalledWith(listKey, THREAD_TTL_SECONDS);
  });

  it('defaults to THREAD_TTL_SECONDS when ttlSeconds is omitted', async () => {
    const redis = createMockRedis(retriedThread);
    const client = createMockClient();

    const invoker = createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
    });

    await invoker(invokerConfig);

    expect(redis.lTrim).toHaveBeenCalledWith(listKey, 0, 0);
    expect(redis.expire).toHaveBeenCalledWith(listKey, THREAD_TTL_SECONDS);
  });
});

describe('Google GenAI model invoker — abort', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function abortError(message = 'This operation was aborted'): Error {
    const error = new Error(message);
    error.name = 'AbortError';
    return error;
  }

  function createAbortingClient(error: Error) {
    return {
      models: {
        generateContentStream: vi.fn().mockRejectedValue(error),
      },
      caches: {
        create: vi.fn(),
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

    const redis = createMockRedis(defaultStored);
    const error = abortError();
    const client = createAbortingClient(error);
    const invoker = createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
    });

    await expect(invoker(invokerConfig)).rejects.toSatisfy(
      (thrown: unknown) =>
        thrown instanceof CancelledFailure &&
        thrown.message === 'Google GenAI stream aborted' &&
        thrown.cause === error,
    );
  });

  it('maps SDK AbortError to a retryable llm.request_timeout when the activity was not cancelled', async () => {
    const redis = createMockRedis(defaultStored);
    const error = abortError();
    const client = createAbortingClient(error);
    const invoker = createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
    });

    await expect(invoker(invokerConfig)).rejects.toSatisfy(
      (thrown: unknown) =>
        thrown instanceof ApplicationFailure &&
        thrown.type === 'llm.request_timeout' &&
        thrown.nonRetryable === false &&
        thrown.message === 'model request timed out',
    );
  });

  it('does not swallow non-abort stream errors', async () => {
    const redis = createMockRedis(defaultStored);
    const error = new Error('model failed');
    const client = createAbortingClient(error);
    const invoker = createGoogleGenAiModelInvoker({
      redis: redis as never,
      client: client as never,
      model: 'gemini-2.5-flash',
    });

    await expect(invoker(invokerConfig)).rejects.toBe(error);
  });
});

it('persists the model response inside the activity and replaces the prior attempt on retry', async () => {
  const redis = createFakeRedis();
  const thread = createThreadManager<{ id: string }>({
    redis,
    threadId: 'thread',
    idOf: (m) => m.id,
  });
  await thread.initialize();
  await redis.rPush(
    'messages:thread:thread',
    JSON.stringify({
      id: 'user',
      content: { role: 'user', parts: [{ text: 'hello' }] },
    }),
  );

  const client = createMockClient();
  const invokeModel = createGoogleGenAiModelInvoker({
    redis: redis,
    client: client as never,
    model: 'gemini-test',
  });
  const config = {
    threadId: 'thread',
    assistantMessageId: 'assistant',
    agentName: 'Agent',
    state: { tools: [] } as never,
  };
  expect((await invokeModel(config)).resultAppended).toBe(true);
  await invokeModel(config);
  expect((await thread.load()).map((m) => m.id)).toEqual(['user', 'assistant']);
});
