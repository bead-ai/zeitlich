import { decodeFailure } from '../../../errors-temporal/index.ts';

import { createThreadManager } from '../../../lib/thread/manager.ts';
import { createFakeRedis } from '../../../lib/thread/test-utils.ts';
import { createOpenAiClient, type OpenAiClientConfig } from './client.ts';
import {
  createOpenAiModelInvoker,
  type OpenAiModelInvokerConfig,
} from './model-invoker.ts';
import type { StoredItem } from './thread-manager.ts';
import { readOpenAiTranscript } from './transcript.ts';

import type { Responses } from 'openai/resources/responses/responses';
import { describe, expect, it, vi } from 'vitest';

function createMockRedis(stored: StoredItem[]) {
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

function response(overrides: Partial<Responses.Response> = {}) {
  return {
    id: 'resp-1',
    object: 'response',
    status: 'completed',
    output: [],
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      input_tokens_details: { cached_tokens: 4 },
      output_tokens_details: { reasoning_tokens: 3 },
    },
    ...overrides,
  } as unknown as Responses.Response;
}

/** A stream that ends on one terminal event, as the SDK produces. */
function createMockClient(
  final: Responses.Response,
  type = 'response.completed',
) {
  const create = vi.fn().mockResolvedValue({
    async *[Symbol.asyncIterator]() {
      yield { type: 'response.output_text.delta', delta: 'h' };
      yield { type, response: final };
    },
  });
  return { client: { responses: { create } }, create };
}

const THREAD = [
  { id: 'item-1', item: { role: 'user', content: 'hello' } },
] as StoredItem[];

const STRICT_TOOL = {
  name: 'write_file',
  description: 'Write a file.',
  strict: true,
  schema: {
    type: 'object',
    properties: { path: { type: 'string' }, mode: { type: 'string' } },
    required: ['path'],
    additionalProperties: false,
  },
};

const LOOSE_TOOL = {
  name: 'read_file',
  description: 'Read a file.',
  schema: { type: 'object', properties: { path: { type: 'string' } } },
};

function invoke(
  client: unknown,
  redis = createMockRedis(THREAD),
  options: Partial<OpenAiModelInvokerConfig> = {},
  tools: unknown[] = [],
) {
  return createOpenAiModelInvoker({
    redis: redis as never,
    client: client as never,
    model: { 'bedrock-mantle': 'openai.gpt-6-astra' },
    ...options,
  })({
    threadId: 'thread-1',
    assistantMessageId: 'assistant-1',
    state: { tools } as never,
    agentName: 'Agent',
  });
}

describe('createOpenAiModelInvoker', () => {
  it('resolves the model id for the configured route', async () => {
    const { client, create } = createMockClient(response());
    await invoke(client);

    expect(create.mock.calls[0]?.[0]).toMatchObject({
      model: 'openai.gpt-6-astra',
      stream: true,
      store: false,
    });
  });

  it('fails a spec with no id for the active route, rather than calling the wrong model', () => {
    expect(() =>
      createOpenAiModelInvoker({
        redis: createMockRedis([]) as never,
        client: {} as never,
        model: { bedrock: 'global.openai.gpt-6-astra' },
        provider: 'bedrock-mantle',
      }),
    ).toThrow(/No "bedrock-mantle" model id configured/);
  });

  it('reports a tool call under call_id, which is what a result refers back to', async () => {
    const { client } = createMockClient(
      response({
        output: [
          {
            type: 'function_call',
            id: 'fc_item_1',
            call_id: 'call_abc',
            name: 'write_file',
            arguments: '{"path":"/a.txt"}',
          },
        ] as never,
      }),
    );

    const result = await invoke(client);

    expect(result.rawToolCalls).toEqual([
      { id: 'call_abc', name: 'write_file', args: { path: '/a.txt' } },
    ]);
  });

  it('sends opted-in tools as strict, with every property required', async () => {
    const { client, create } = createMockClient(response());
    await invoke(client, undefined, {}, [STRICT_TOOL, { ...LOOSE_TOOL }]);

    const [[params]] = create.mock.calls;
    const [strict, loose] = params.tools;
    expect(strict).toMatchObject({
      name: 'write_file',
      strict: true,
      parameters: {
        required: ['path', 'mode'],
        additionalProperties: false,
      },
    });
    expect(loose).toMatchObject({ name: 'read_file', strict: false });
    expect(loose.parameters).toBe(LOOSE_TOOL.schema);
  });

  it('drops the null a strict call sends for an optional argument', async () => {
    const { client } = createMockClient(
      response({
        output: [
          {
            type: 'function_call',
            id: 'fc_item_1',
            call_id: 'call_abc',
            name: 'write_file',
            arguments: '{"path":"/a.txt","mode":null}',
          },
        ] as never,
      }),
    );

    const result = await invoke(client, undefined, {}, [STRICT_TOOL]);

    expect(result.rawToolCalls[0]?.args).toEqual({ path: '/a.txt' });
  });

  it('hands malformed tool arguments to the router as empty, so the turn re-rolls', async () => {
    const { client } = createMockClient(
      response({
        output: [
          {
            type: 'function_call',
            id: 'fc_item_1',
            call_id: 'call_abc',
            name: 'write_file',
            arguments: '{"path": ',
          },
        ] as never,
      }),
    );

    const result = await invoke(client);

    expect(result.rawToolCalls[0]?.args).toEqual({});
  });

  it('omits echoed instructions and tools from the result, so they are not stored in workflow history', async () => {
    const { client } = createMockClient(
      response({
        instructions: 'You are a reviewer.',
        tools: [
          {
            type: 'function',
            name: 'ExitPlanMode',
            description: 'exit',
            parameters: { type: 'object' },
            strict: false,
          },
        ] as never,
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'ok' }],
          },
        ] as never,
      }),
    );

    const result = await invoke(client);

    expect(result.message.instructions).toBeNull();
    expect(result.message.tools).toEqual([]);
    expect(result.message.output).toEqual([
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'ok' }],
      },
    ]);
  });

  it('maps usage, splitting the cached reads out of the input count', async () => {
    const { client } = createMockClient(response());
    const result = await invoke(client);

    // `input_tokens` includes the 4 cached ones; reasoning stays in output.
    expect(result.usage).toEqual({
      inputTokens: 6,
      outputTokens: 5,
      cachedReadTokens: 4,
      reasonTokens: 3,
    });
  });

  it('splits cache writes out of the input count, since Bedrock bills them at their own rate', async () => {
    const { client } = createMockClient(
      response({
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          input_tokens_details: { cached_tokens: 4, cache_write_tokens: 3 },
          output_tokens_details: { reasoning_tokens: 0 },
        } as never,
      }),
    );
    const result = await invoke(client);

    expect(result.usage).toMatchObject({
      inputTokens: 3,
      cachedReadTokens: 4,
      cachedWriteTokens: 3,
    });
  });

  it('routes every turn of a thread to the same cache', async () => {
    const { client, create } = createMockClient(response());
    await invoke(client);

    const params = create.mock.calls[0]?.[0];
    expect(params.prompt_cache_key).toBe('thread-1');
    expect(params).not.toHaveProperty('prompt_cache_options');
  });

  it('sends the configured cache lifetime', async () => {
    const { client, create } = createMockClient(response());
    await invoke(client, undefined, { promptCache: { ttl: '12h' } });

    expect(create.mock.calls[0]?.[0]).toMatchObject({
      prompt_cache_key: 'thread-1',
      prompt_cache_options: { ttl: '12h' },
    });
  });

  it('opts out of caching with explicit mode and no breakpoints', async () => {
    const { client, create } = createMockClient(response());
    await invoke(client, undefined, { promptCache: false });

    const params = create.mock.calls[0]?.[0];
    expect(params.prompt_cache_options).toEqual({ mode: 'explicit' });
    expect(params).not.toHaveProperty('prompt_cache_key');
  });

  it("constrains the answer to the session's schema and returns it without the nulls strict mode adds", async () => {
    const outputFormat = {
      type: 'object',
      properties: { passed: { type: 'boolean' }, note: { type: 'string' } },
      required: ['passed'],
      additionalProperties: false,
    };
    const { client, create } = createMockClient(
      response({
        output: [
          {
            type: 'message',
            id: 'msg_1',
            role: 'assistant',
            status: 'completed',
            content: [
              { type: 'output_text', text: '{"passed":true,', annotations: [] },
              { type: 'output_text', text: '"note":null}', annotations: [] },
            ],
          },
        ] as never,
      }),
    );

    const result = await createOpenAiModelInvoker({
      redis: createMockRedis(THREAD) as never,
      client: client,
      model: { 'bedrock-mantle': 'openai.gpt-6-astra' },
    })({
      threadId: 'thread-1',
      assistantMessageId: 'assistant-1',
      state: { tools: [], outputFormat } as never,
      agentName: 'Agent',
    });

    expect(create.mock.calls[0]?.[0].text).toEqual({
      format: {
        type: 'json_schema',
        name: 'output',
        strict: true,
        schema: {
          ...outputFormat,
          required: ['passed', 'note'],
          properties: {
            passed: { type: 'boolean' },
            note: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          },
        },
      },
    });
    expect(result.text).toBe('{"passed":true}');
  });

  it('sends the request onPrepareRequest returns', async () => {
    const { client, create } = createMockClient(response());
    await invoke(client, undefined, {
      onPrepareRequest: (request) => ({
        ...request,
        instructions: 'rewritten',
        input: [...request.input, { role: 'user', content: 'appended' }],
      }),
    });

    const params = create.mock.calls[0]?.[0];
    expect(params.instructions).toBe('rewritten');
    expect(params.input).toHaveLength(2);
  });

  it('keys the usage by provider and the model the response names', async () => {
    const { client } = createMockClient(response({ model: 'gpt-served' }));
    const result = await invoke(client);

    expect(result.model).toBe('bedrock-mantle:gpt-served');
  });

  it('passes a truncation through, because its tool calls are still usable', async () => {
    const { client } = createMockClient(
      response({
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
      } as never),
      'response.incomplete',
    );

    await expect(invoke(client)).resolves.toMatchObject({ rawToolCalls: [] });
  });

  it('raises a refusal, which arrives on a successful response', async () => {
    const { client } = createMockClient(
      response({
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'refusal', refusal: 'no' }],
          },
        ] as never,
      }),
    );

    await expect(invoke(client)).rejects.toSatisfy((error: unknown) => {
      const decoded = decodeFailure(error);
      return (
        decoded.tag === 'Application' && decoded.failure.tag === 'llm.blocked'
      );
    });
  });

  it('raises an empty response when the stream carried no terminal event', async () => {
    const create = vi.fn().mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        yield { type: 'response.output_text.delta', delta: 'h' };
      },
    });

    await expect(invoke({ responses: { create } })).rejects.toSatisfy(
      (error: unknown) => {
        const decoded = decodeFailure(error);
        return (
          decoded.tag === 'Application' &&
          decoded.failure.tag === 'llm.empty_response'
        );
      },
    );
  });

  it('classifies a context overflow, which OpenAI raises as a 400', async () => {
    const create = vi.fn().mockRejectedValue(
      Object.assign(new Error('too long'), {
        status: 400,
        error: { code: 'context_length_exceeded' },
      }),
    );

    await expect(invoke({ responses: { create } })).rejects.toSatisfy(
      (error: unknown) => {
        const decoded = decodeFailure(error);
        return (
          decoded.tag === 'Application' &&
          decoded.failure.tag === 'llm.context_exceeded' &&
          decoded.failure.kind === 'business'
        );
      },
    );
  });
});

describe('createOpenAiModelInvoker hooks', () => {
  it('applies onPrepareMessage before sending, so a rewritten block reaches the API', async () => {
    const { client, create } = createMockClient(response());
    const redis = createMockRedis([
      {
        id: 'item-1',
        item: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      },
    ] as unknown as StoredItem[]);

    await createOpenAiModelInvoker({
      redis: redis as never,
      client: client,
      model: 'openai.gpt-6-astra',
      hooks: {
        onPrepareMessage: (stored) => ({
          ...stored,
          item: {
            ...(stored.item as object),
            content: [{ type: 'input_text', text: 'hi' }],
          } as StoredItem['item'],
        }),
      },
    })({
      threadId: 'thread-1',
      assistantMessageId: 'assistant-1',
      state: { tools: [] } as never,
      agentName: 'Agent',
    });

    expect(create.mock.calls[0]?.[0].input).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
    ]);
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
    JSON.stringify({ id: 'user', item: { role: 'user', content: 'hello' } }),
  );

  const output = [
    { type: 'reasoning', id: 'reason', summary: [] },
    {
      type: 'function_call',
      id: 'item',
      call_id: 'call',
      name: 'Read',
      arguments: '{}',
    },
  ] as Responses.ResponseOutputItem[];
  const { client } = createMockClient(response({ output }));
  const invokeModel = createOpenAiModelInvoker({
    redis: redis,
    client: client,
    model: 'test-model',
  });
  const config = {
    threadId: 'thread',
    assistantMessageId: 'assistant',
    agentName: 'Agent',
    state: { tools: [] } as never,
  };
  expect((await invokeModel(config)).resultAppended).toBe(true);
  await invokeModel(config);
  expect((await thread.load()).map((m) => m.id)).toEqual([
    'user',
    'assistant',
    'assistant:1',
  ]);
});

describe('createOpenAiClient', () => {
  const WireResponse = {
    id: 'resp-wire',
    object: 'response',
    created_at: 0,
    status: 'completed',
    model: 'openai.gpt-test',
    output: [],
  };

  function createTransportStub(): {
    headers: Headers[];
    fetch: NonNullable<OpenAiClientConfig['fetch']>;
  } {
    const headers: Headers[] = [];
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      headers.push(new Headers(init?.headers));
      return new Response(JSON.stringify(WireResponse), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    return { headers, fetch };
  }

  it("sends the key to OpenAI's own API, unsigned", async () => {
    const { headers, fetch } = createTransportStub();
    const client = createOpenAiClient({
      provider: 'openai',
      apiKey: 'test-key',
      fetch,
      maxRetries: 0,
    });

    await client.responses.create({ model: 'gpt-test', input: 'hi' });

    expect(client.baseURL).toBe('https://api.openai.com/v1');
    expect(headers[0]?.get('authorization')).toBe('Bearer test-key');
  });

  // Without the header Mantle bills and retains under the account's `default`
  // project, whose retention follows the account rather than the project's.
  it('names the Mantle project on every request', async () => {
    const { headers, fetch } = createTransportStub();
    const client = createOpenAiClient({
      provider: 'bedrock-mantle',
      awsRegion: 'us-east-1',
      project: 'proj_abc123',
      fetch,
      maxRetries: 0,
    });

    await client.responses.create({ model: 'openai.gpt-test', input: 'hi' });

    expect(headers[0]?.get('openai-project')).toBe('proj_abc123');
  });

  it('sends no project when none is configured', async () => {
    const { headers, fetch } = createTransportStub();
    const client = createOpenAiClient({
      provider: 'bedrock-mantle',
      awsRegion: 'us-east-1',
      fetch,
      maxRetries: 0,
    });

    await client.responses.create({ model: 'openai.gpt-test', input: 'hi' });

    expect(headers[0]?.has('openai-project')).toBe(false);
  });

  it('sends no project to Bedrock Runtime, which has none', async () => {
    const { headers, fetch } = createTransportStub();
    const client = createOpenAiClient({
      provider: 'bedrock',
      awsRegion: 'us-east-1',
      project: 'proj_abc123',
      fetch,
      maxRetries: 0,
    });

    await client.responses.create({ model: 'openai.gpt-test', input: 'hi' });

    expect(headers[0]?.has('openai-project')).toBe(false);
  });
});

describe('readOpenAiTranscript', () => {
  it('folds one turn of items into one assistant step', () => {
    const steps = readOpenAiTranscript([
      {
        id: 's',
        item: { role: 'developer', content: 'Be brief.' },
        isSystem: true,
      },
      {
        id: 'h',
        item: {
          role: 'user',
          content: [{ type: 'input_text', text: 'Do it.' }],
        },
      },
      {
        id: 'a1',
        item: {
          type: 'reasoning',
          id: 'rs',
          summary: [{ type: 'summary_text', text: 'think' }],
        },
      },
      {
        id: 'a1:1',
        item: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Reading.' }],
        },
      },
      {
        id: 'a1:2',
        item: {
          type: 'function_call',
          call_id: 'call_1',
          name: 'Read',
          arguments: '{"path":"/a"}',
        },
      },
      {
        id: 't1',
        item: {
          type: 'function_call_output',
          call_id: 'call_1',
          output: 'file body',
        },
      },
      {
        id: 'a2',
        item: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Done.' }],
        },
      },
    ]);
    expect(steps).toEqual([
      { messageId: 's', kind: 'system', text: 'Be brief.' },
      { messageId: 'h', kind: 'human', text: 'Do it.' },
      {
        messageId: 'a1',
        kind: 'assistant',
        thinking: 'think',
        text: 'Reading.',
        toolCalls: [{ id: 'call_1', name: 'Read', args: { path: '/a' } }],
      },
      {
        messageId: 't1',
        kind: 'tool.result',
        toolCallId: 'call_1',
        value: 'file body',
      },
      { messageId: 'a2', kind: 'assistant', text: 'Done.', toolCalls: [] },
    ]);
  });
});
