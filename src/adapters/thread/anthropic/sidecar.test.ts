import type { SidecarRequest } from '../../../lib/model/sidecar.ts';
import {
  countTurns,
  coveredTurns,
  createAnthropicSidecarInvoker,
  cutThroughTurn,
  fromLatestCompaction,
  SIDECAR_EFFORT_BETA,
  SIDECAR_PICTURE_NOTE,
  turnNumbering,
  turnReasoning,
} from './sidecar.ts';
import type { StoredMessage } from './thread-manager.ts';

import type Anthropic from '@anthropic-ai/sdk';
import { ApplicationFailure, CancelledFailure } from '@temporalio/common';
import { describe, expect, it, vi } from 'vitest';

const stored = [
  {
    id: 'sys',
    isSystem: true,
    message: { role: 'user', content: 'Stored prompt' },
  },
  { id: 'h1', message: { role: 'user', content: 'Read ledger.xlsx' } },
  {
    id: 'a1',
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Reading.' },
        {
          type: 'tool_use',
          id: 'c1',
          name: 'Read',
          input: { path: 'ledger.xlsx' },
        },
      ],
    },
  },
  {
    id: 't1',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'rows' }],
    },
  },
];

function createMockRedis(messages: unknown[] = stored) {
  const list = messages.map((message) => JSON.stringify(message));
  return {
    lRange: vi.fn().mockResolvedValue(list),
    lLen: vi.fn().mockResolvedValue(list.length),
    get: vi.fn().mockResolvedValue('anthropic'),
    exists: vi.fn().mockResolvedValue(1),
    lTrim: vi.fn().mockResolvedValue('OK'),
    del: vi.fn().mockResolvedValue(1),
    set: vi.fn().mockResolvedValue('OK'),
    rPush: vi.fn().mockResolvedValue(1),
    expire: vi.fn().mockResolvedValue(1),
    eval: vi.fn().mockResolvedValue(1),
  };
}

function createMockClient(
  text = 'It read the ledger.',
  calls: Anthropic.Messages.ToolUseBlock[] = [],
) {
  const finalMessage: Anthropic.Messages.Message = {
    id: 'msg',
    type: 'message',
    role: 'assistant',
    container: null,
    diagnostics: null,
    model: 'claude-served',
    content: [{ type: 'text', text, citations: null }, ...calls],
    stop_details: null,
    stop_reason: calls.length > 0 ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: {
      cache_creation: null,
      cache_creation_input_tokens: 10,
      cache_read_input_tokens: 500,
      inference_geo: null,
      input_tokens: 40,
      output_tokens: 12,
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
  return {
    client: { messages: { stream: vi.fn().mockReturnValue(stream) } },
    stream,
  };
}

const request: SidecarRequest = {
  threadId: 't1',
  agentName: 'agent',
  state: {
    status: 'RUNNING',
    version: 1,
    turns: 1,
    tools: [
      {
        name: 'Read',
        description: 'Reads a file.',
        schema: { type: 'object', properties: { path: { type: 'string' } } },
      },
    ],
    systemPrompt: 'You are the agent.',
    tasks: [],
  } as never,
  instruction: 'What happened in turn 1?',
};

const cacheMarked = (message: Anthropic.Messages.MessageParam) =>
  Array.isArray(message.content) &&
  message.content.some(
    (block) =>
      (block as { cache_control?: unknown }).cache_control !== undefined,
  );

describe('createAnthropicSidecarInvoker', () => {
  it('sends the stored messages it is handed without reading the hot tier', async () => {
    const redis = createMockRedis([]);
    const { client } = createMockClient();
    const sidecar = createAnthropicSidecarInvoker({
      redis: redis as never,
      client: client,
      model: 'claude-cheap',
    });

    const response = await sidecar({
      ...request,
      messages: stored.map((message) => JSON.stringify(message)),
    });

    expect(redis.lRange).not.toHaveBeenCalled();
    expect(response.turns).toBe(1);
    const params = client.messages.stream.mock.calls[0]?.[0] as {
      messages: Anthropic.Messages.MessageParam[];
    };
    expect(JSON.stringify(params.messages)).toContain('Read ledger.xlsx');
  });

  it('replaces each picture in the thread with a note unless asked to keep them', async () => {
    const picture = {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
    };
    const pictured = [
      ...stored.slice(0, 3),
      {
        id: 't1',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'c1',
              content: [{ type: 'text', text: 'Page 1' }, picture],
            },
            picture,
          ],
        },
      },
    ];
    const sent = async (keepPictures?: boolean) => {
      const { client } = createMockClient();
      await createAnthropicSidecarInvoker({
        redis: createMockRedis([]) as never,
        client: client,
        model: 'claude-cheap',
        ...(keepPictures !== undefined && { keepPictures }),
      })({
        ...request,
        messages: pictured.map((message) => JSON.stringify(message)),
      });
      const params = client.messages.stream.mock.calls[0]?.[0] as {
        messages: Anthropic.Messages.MessageParam[];
      };
      return params.messages[2]?.content;
    };

    const note = { type: 'text', text: SIDECAR_PICTURE_NOTE };
    expect(await sent()).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 'c1',
        content: [{ type: 'text', text: 'Page 1' }, note],
      },
      expect.objectContaining(note),
    ]);
    expect(JSON.stringify(await sent(true))).toContain('"type":"image"');
  });

  it("sends the agent's own prefix plus the instruction, marks two cache points and writes nothing", async () => {
    const redis = createMockRedis();
    const { client } = createMockClient();
    const sidecar = createAnthropicSidecarInvoker({
      redis: redis as never,
      client: client,
      model: 'claude-cheap',
      maxTokens: 500,
    });

    const response = await sidecar(request);

    expect(response).toEqual({
      text: 'It read the ledger.',
      turns: 1,
      model: 'bedrock:claude-served',
      usage: expect.objectContaining({
        inputTokens: 40,
        outputTokens: 12,
        cachedReadTokens: 500,
      }),
    });
    const params = client.messages.stream.mock
      .calls[0]?.[0] as Anthropic.Messages.MessageCreateParams;
    expect(params.model).toBe('claude-cheap');
    expect(params.max_tokens).toBe(500);
    expect(params.system).toBe('You are the agent.');
    expect(
      (params.tools as Anthropic.Messages.Tool[]).map((tool) => tool.name),
    ).toEqual(['Read', 'sidecar_record_note', 'sidecar_submit_analysis']);
    expect(
      (params.tools as Anthropic.Messages.Tool[]).map((tool) => tool.strict),
    ).toEqual([undefined, true, true]);
    expect(params).not.toHaveProperty('tool_choice');
    expect(params.messages).toHaveLength(4);
    expect(params.messages[3]).toMatchObject({
      role: 'user',
      content: [{ type: 'text', text: 'What happened in turn 1?' }],
    });
    expect(
      params.messages
        .filter(cacheMarked)
        .map((m) => params.messages.indexOf(m)),
    ).toEqual([2, 3]);
    expect(params).not.toHaveProperty('thinking');
    expect(params).not.toHaveProperty('output_config');
    for (const write of [
      redis.rPush,
      redis.set,
      redis.lTrim,
      redis.del,
      redis.eval,
    ]) {
      expect(write).not.toHaveBeenCalled();
    }
  });

  it("sends an agent's strict tool without strict mode, so only its own two share the grammar", async () => {
    const { client } = createMockClient();
    const sidecar = createAnthropicSidecarInvoker({
      redis: createMockRedis() as never,
      client: client,
      model: 'claude-cheap',
    });
    const [read] = request.state.tools;

    await sidecar({
      ...request,
      state: { ...request.state, tools: [{ ...read, strict: true }] },
    });

    const params = client.messages.stream.mock
      .calls[0]?.[0] as Anthropic.Messages.MessageCreateParams;
    const tools = params.tools as Anthropic.Messages.Tool[];
    expect(tools.map((tool) => tool.strict)).toEqual([undefined, true, true]);
    expect(tools[0]?.input_schema).toEqual(read.schema);
  });

  it("hands back its own tool's call and ignores a call to the agent's tools", async () => {
    const use = (name: string, input: unknown) =>
      ({
        type: 'tool_use',
        id: `u-${name}`,
        name,
        input,
        caller: null,
      }) as unknown as Anthropic.Messages.ToolUseBlock;
    const { client } = createMockClient('', [
      use('Read', { path: 'x' }),
      use('sidecar_record_note', { text: 'It read the ledger.' }),
    ]);
    const sidecar = createAnthropicSidecarInvoker({
      redis: createMockRedis([]) as never,
      client: client,
      model: 'claude-cheap',
    });

    const response = await sidecar({
      ...request,
      messages: stored.map((message) => JSON.stringify(message)),
    });
    expect(response.toolCall).toEqual({
      name: 'sidecar_record_note',
      input: { text: 'It read the ledger.' },
    });

    const { client: prose } = createMockClient('It read it.', [
      use('Read', { path: 'x' }),
    ]);
    const plain = await createAnthropicSidecarInvoker({
      redis: createMockRedis([]) as never,
      client: prose,
      model: 'claude-cheap',
    })({ ...request, messages: stored.map((m) => JSON.stringify(m)) });
    expect(plain).not.toHaveProperty('toolCall');
    expect(plain.text).toBe('It read it.');
  });

  it("leaves out the agent's per-message effort, which sets the agent's own", async () => {
    const [prompt, ask, call, result] = stored;
    const directive = {
      id: 'a1:effort-low',
      message: {
        role: 'system',
        content: [],
        output_config: { effort: 'low' },
      },
    };
    const redis = createMockRedis([prompt, ask, directive, call, result]);
    const { client } = createMockClient();
    const sidecar = createAnthropicSidecarInvoker({
      redis: redis as never,
      client: client,
      model: 'claude-cheap',
    });

    const response = await sidecar(request);

    expect(response.turns).toBe(1);
    const params = client.messages.stream.mock
      .calls[0]?.[0] as Anthropic.Messages.MessageCreateParams;
    expect(params.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
      'user',
    ]);
    expect(JSON.stringify(params)).not.toContain('output_config');
  });

  it('sets the effort the request asks for after the thread, under the per-message effort beta', async () => {
    const { client } = createMockClient();
    const sidecar = createAnthropicSidecarInvoker({
      redis: createMockRedis() as never,
      client: client,
      model: 'claude-cheap',
    });

    await sidecar({ ...request, effort: 'high', maxTokens: 4_096 });

    const [params, options] = client.messages.stream.mock.calls[0] as [
      Anthropic.Messages.MessageCreateParams,
      { headers?: Record<string, string> },
    ];
    expect(params).not.toHaveProperty('output_config');
    expect(params.messages.slice(-2)).toMatchObject([
      { role: 'system', content: [], output_config: { effort: 'high' } },
      { role: 'user', content: [{ text: 'What happened in turn 1?' }] },
    ]);
    expect(
      params.messages
        .filter(cacheMarked)
        .map((m) => params.messages.indexOf(m)),
    ).toEqual([2, 4]);
    expect(options.headers).toEqual({ 'anthropic-beta': SIDECAR_EFFORT_BETA });
    expect(params.max_tokens).toBe(4_096);
  });

  it('requires the named sidecar tool only when the request asks for it', async () => {
    const { client } = createMockClient();
    const sidecar = createAnthropicSidecarInvoker({
      redis: createMockRedis() as never,
      client: client,
      model: 'claude-cheap',
    });

    await sidecar(request);
    await sidecar({ ...request, requireTool: 'sidecar_submit_analysis' });

    const [[plain], [required]] = client.messages.stream.mock.calls as [
      [Anthropic.Messages.MessageCreateParams],
      [Anthropic.Messages.MessageCreateParams],
    ];
    expect(plain).not.toHaveProperty('tool_choice');
    expect(required.tool_choice).toEqual({
      type: 'tool',
      name: 'sidecar_submit_analysis',
    });
  });

  it('sends the thread through the committed turn, leaving a later turn out', async () => {
    const later = [
      ...stored,
      {
        id: 'a2',
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'c2', name: 'Read', input: { path: 'x' } },
          ],
        },
      },
    ];
    const redis = createMockRedis(later);
    const { client } = createMockClient();
    const sidecar = createAnthropicSidecarInvoker({
      redis: redis as never,
      client: client,
      model: 'claude-cheap',
    });
    const response = await sidecar({ ...request, throughMessageId: 'a1' });
    expect(response.turns).toBe(1);
    const params = client.messages.stream.mock
      .calls[0]?.[0] as Anthropic.Messages.MessageCreateParams;
    // Human, assistant a1, its tool result, the instruction.
    expect(params.messages).toHaveLength(4);
    expect(params.messages[3]).toMatchObject({ role: 'user' });

    // Without an id (or one the thread lost), the incomplete tail is cut.
    const whole = await createAnthropicSidecarInvoker({
      redis: createMockRedis(later) as never,
      client: createMockClient().client,
      model: 'claude-cheap',
    })({ ...request, throughMessageId: 'gone' });
    expect(whole.turns).toBe(1);
  });

  it('appends which turns a note covers, their tools and their thinking to the instruction only when asked, leaving the thread as it is', async () => {
    const thinking = [
      ...stored.slice(0, 2),
      {
        id: 'a1',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'thinking',
              thinking: 'Unsure whether the ledger or the journal is meant.',
              signature: 'sig',
            },
            { type: 'text', text: 'Reading.' },
            {
              type: 'tool_use',
              id: 'c1',
              name: 'Read',
              input: { path: 'ledger.xlsx' },
            },
          ],
        },
      },
      stored[3],
    ];
    const sent = async (asked: Partial<SidecarRequest>) => {
      const { client } = createMockClient();
      await createAnthropicSidecarInvoker({
        redis: createMockRedis(thinking) as never,
        client: client,
        model: 'claude-cheap',
      })({ ...request, ...asked });
      return client.messages.stream.mock
        .calls[0]?.[0] as Anthropic.Messages.MessageCreateParams;
    };

    const note = await sent({ reasoningTurns: 1 });
    const final = await sent({});

    const instruction = (params: Anthropic.Messages.MessageCreateParams) =>
      JSON.stringify(params.messages.at(-1)?.content);
    expect(instruction(note)).toContain(
      'The note covers turn 1 only: the last assistant message above, which called Read.',
    );
    expect(instruction(final)).not.toContain('The note covers');
    expect(instruction(note)).toContain(
      JSON.stringify(
        '<reasoning turn="1">\nUnsure whether the ledger or the journal is meant.\n</reasoning>',
      ).slice(1, -1),
    );
    expect(note.messages.at(-1)).toMatchObject({
      content: [
        { text: expect.stringMatching(/^What happened in turn 1\?\n\n/) },
      ],
    });
    expect(final.messages.at(-1)).toMatchObject({
      content: [{ type: 'text', text: 'What happened in turn 1?' }],
    });
    expect(note.messages.slice(0, -1)).toEqual(final.messages.slice(0, -1));
  });

  it('reports how much reasoning the turns a note covers carried, and sends the split field only with topics', async () => {
    const withThinking = [
      ...stored.slice(0, 2),
      {
        id: 'a1',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Which sheet?', signature: 'sig' },
            { type: 'text', text: 'Reading.' },
          ],
        },
      },
    ];
    const call = async (asked: Partial<SidecarRequest>) => {
      const { client } = createMockClient();
      const response = await createAnthropicSidecarInvoker({
        redis: createMockRedis(withThinking) as never,
        client: client,
        model: 'claude-cheap',
      })({ ...request, ...asked });
      const params = client.messages.stream.mock
        .calls[0]?.[0] as Anthropic.Messages.MessageCreateParams;
      const note = (
        params.tools as Anthropic.Messages.Tool[] | undefined
      )?.find((tool) => tool.name === 'sidecar_record_note');
      return {
        response,
        fields: Object.keys(note?.input_schema.properties ?? {}),
      };
    };

    const labelled = await call({
      reasoningTurns: 1,
      noteFields: { thinkingTopics: ['evidence', 'layout'], items: true },
    });
    expect(labelled.response.reasoningChars).toBe('Which sheet?'.length);
    expect(labelled.fields).toEqual(
      expect.arrayContaining(['thinking', 'items']),
    );

    const plain = await call({});
    expect(plain.response.reasoningChars).toBeUndefined();
    expect(plain.fields).not.toContain('thinking');
    expect(plain.fields).not.toContain('items');
  });

  it('says how the turns sent are numbered only when asked', async () => {
    const instructionOf = async (asked: Partial<SidecarRequest>) => {
      const { client } = createMockClient();
      await createAnthropicSidecarInvoker({
        redis: createMockRedis() as never,
        client: client,
        model: 'claude-cheap',
      })({ ...request, ...asked });
      const params = client.messages.stream.mock
        .calls[0]?.[0] as Anthropic.Messages.MessageCreateParams;
      const content = params.messages.at(-1)?.content ?? [];
      return (content as { text: string }[])[0]?.text;
    };

    expect(await instructionOf({})).toBe('What happened in turn 1?');
    expect(await instructionOf({ numberTurns: true })).toBe(
      'What happened in turn 1?\n\nHow the turns are numbered: The one assistant message above is turn 1.',
    );
  });

  it('looks up the quotes of a submitted analysis in the thread, and leaves a note as it came', async () => {
    const use = (name: string, input: unknown) =>
      ({
        type: 'tool_use',
        id: `u-${name}`,
        name,
        input,
        caller: null,
      }) as unknown as Anthropic.Messages.ToolUseBlock;
    const answered = async (call: Anthropic.Messages.ToolUseBlock) => {
      const { client } = createMockClient('', [call]);
      return createAnthropicSidecarInvoker({
        redis: createMockRedis() as never,
        client: client,
        model: 'claude-cheap',
      })(request);
    };

    const analysis = await answered(
      use('sidecar_submit_analysis', {
        findings: [
          {
            evidence: [
              { turn: 9, quote: 'ledger.xlsx' },
              { turn: 1, quote: 'It opened the journal instead.' },
            ],
          },
        ],
      }),
    );
    expect(analysis.toolCall?.input).toEqual({
      findings: [
        {
          evidence: [
            { turn: 1, quote: 'ledger.xlsx', ref: 'e1', verified: true },
            {
              turn: 1,
              quote: 'It opened the journal instead.',
              verified: false,
            },
          ],
        },
      ],
    });
    expect(analysis).not.toHaveProperty('map');

    const note = { text: 'Quoted ledger.xlsx.', evidence: [{ quote: 'x' }] };
    expect(
      (await answered(use('sidecar_record_note', note))).toolCall?.input,
    ).toEqual(note);
  });

  it('compiles the map and counts from the stored thread when asked', async () => {
    const redis = createMockRedis();
    const { client } = createMockClient();
    const sidecar = createAnthropicSidecarInvoker({
      redis: redis as never,
      client: client,
      model: 'claude-cheap',
    });
    const response = await sidecar({ ...request, withMap: true });
    expect(response.counts).toMatchObject({
      turns: 1,
      toolCalls: 1,
      messages: 4,
    });
    expect(response.map).toMatchObject({
      threadId: 't1',
      turnsTotal: 1,
      tools: [{ key: 'Read', count: 1 }],
    });
  });

  it('leaves as an ApplicationFailure carrying the classified failure, and as a cancellation on abort', async () => {
    const redis = createMockRedis();
    const { client } = createMockClient();
    client.messages.stream.mockImplementation(() => {
      throw Object.assign(new Error('rate limited'), { status: 429 });
    });
    const sidecar = createAnthropicSidecarInvoker({
      redis: redis as never,
      client: client,
      model: 'claude-cheap',
    });
    const error = await sidecar(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApplicationFailure);
    expect((error as ApplicationFailure).type).toEqual(expect.any(String));

    const aborted = createMockClient();
    aborted.client.messages.stream.mockImplementation(() => {
      throw new Error('aborted');
    });
    const activity = await import('../../../lib/activity.ts');
    const controller = new AbortController();
    controller.abort();
    const spy = vi
      .spyOn(activity, 'getActivityContext')
      .mockReturnValue({ attempt: 1, signal: controller.signal });
    try {
      await expect(
        createAnthropicSidecarInvoker({
          redis: createMockRedis() as never,
          client: aborted.client,
          model: 'claude-cheap',
        })(request),
      ).rejects.toBeInstanceOf(CancelledFailure);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('cutThroughTurn', () => {
  const message = (
    id: string,
    role: 'user' | 'assistant',
    content: unknown,
  ): StoredMessage => ({ id, message: { role, content } }) as StoredMessage;
  const thread: StoredMessage[] = [
    message('h1', 'user', 'go'),
    message('a1', 'assistant', [
      { type: 'tool_use', id: 'c1', name: 'Read', input: {} },
    ]),
    message('t1', 'user', [{ type: 'tool_result', tool_use_id: 'c1' }]),
    message('a2', 'assistant', [
      { type: 'tool_use', id: 'c2', name: 'Read', input: {} },
    ]),
  ];

  it('keeps the named turn and its results, and cuts a trailing incomplete turn otherwise', () => {
    expect(cutThroughTurn(thread, 'a1').map((m) => m.id)).toEqual([
      'h1',
      'a1',
      't1',
    ]);
    expect(cutThroughTurn(thread, undefined).map((m) => m.id)).toEqual([
      'h1',
      'a1',
      't1',
    ]);
    const complete = [
      ...thread,
      message('t2', 'user', [{ type: 'tool_result', tool_use_id: 'c2' }]),
    ];
    expect(cutThroughTurn(complete, undefined)).toHaveLength(5);
    expect(cutThroughTurn(complete, 'a2')).toHaveLength(5);
    expect(cutThroughTurn([], 'a1')).toEqual([]);
  });

  it("leaves out a later run's request after the named turn's results", () => {
    const continued = [
      ...thread.slice(0, 3),
      message('h2', 'user', 'a later request'),
      message('b1', 'assistant', [{ type: 'text', text: 'later' }]),
    ];
    expect(cutThroughTurn(continued, 'a1').map((m) => m.id)).toEqual([
      'h1',
      'a1',
      't1',
    ]);
  });

  it('counts turns from the first of this thread’s own, when one is named', () => {
    expect(countTurns(thread, undefined)).toBe(2);
    expect(countTurns(thread, 'a2')).toBe(1);
    expect(countTurns(thread, 'gone')).toBe(2);
  });
});

describe('turnNumbering', () => {
  const message = (id: string, role: 'user' | 'assistant'): StoredMessage => ({
    id,
    message: { role, content: [{ type: 'text', text: id }] },
  });
  const thread = [
    message('h1', 'user'),
    message('a1', 'assistant'),
    message('a2', 'assistant'),
    message('h2', 'user'),
    message('a3', 'assistant'),
    message('a4', 'assistant'),
  ];

  it('counts every assistant message of a thread sent whole', () => {
    expect(turnNumbering(thread, thread, undefined)).toEqual({
      lastTurn: 4,
      shownTurns: 4,
      copiedTurns: 0,
    });
  });

  it('sets the turns a fork copied apart from its own', () => {
    expect(turnNumbering(thread, thread, 'a3')).toEqual({
      lastTurn: 2,
      shownTurns: 2,
      copiedTurns: 2,
    });
  });

  it('shows fewer turns than the run has after a compaction', () => {
    expect(turnNumbering(thread, thread.slice(4), undefined)).toEqual({
      lastTurn: 4,
      shownTurns: 2,
      copiedTurns: 0,
    });
    expect(turnNumbering(thread, thread.slice(5), 'a2')).toEqual({
      lastTurn: 3,
      shownTurns: 1,
      copiedTurns: 0,
    });
  });
});

describe('turnReasoning', () => {
  const assistant = (id: string, content: unknown[]): StoredMessage =>
    ({ id, message: { role: 'assistant', content } }) as StoredMessage;
  const thought = (thinking: string) => ({
    type: 'thinking',
    thinking,
    signature: 'sig',
  });
  const thread: StoredMessage[] = [
    { id: 'h1', message: { role: 'user', content: 'go' } },
    assistant('a1', [thought('First plan.')]),
    assistant('a2', [thought(''), { type: 'text', text: 'omitted display' }]),
    assistant('a3', [
      { type: 'redacted_thinking', data: 'x' },
      thought('Reading the result.'),
      thought('Then the next file.'),
    ]),
  ];

  it('takes the last turns, numbered as countTurns numbers them, skipping empty and redacted thinking', () => {
    expect(turnReasoning(thread, undefined, 2)).toEqual([
      { turn: 3, text: 'Reading the result.\n\nThen the next file.' },
    ]);
    expect(turnReasoning(thread, undefined, 10).map((r) => r.turn)).toEqual([
      1, 3,
    ]);
    expect(turnReasoning(thread, 'a2', 5).map((r) => r.turn)).toEqual([2]);
    expect(turnReasoning(thread, undefined, 0)).toEqual([]);
  });
});

describe('coveredTurns', () => {
  const assistant = (id: string, content: unknown[]): StoredMessage =>
    ({ id, message: { role: 'assistant', content } }) as StoredMessage;
  const call = (name: string) => ({
    type: 'tool_use',
    id: `call-${name}`,
    name,
    input: {},
  });
  const thread: StoredMessage[] = [
    { id: 'h1', message: { role: 'user', content: 'go' } },
    assistant('a1', [call('WriteCells'), call('PlaceEvidence')]),
    assistant('a2', [{ type: 'text', text: 'Done.' }]),
    assistant('a3', [call('ReadReport')]),
  ];

  it('takes the last turns with the tools each called, numbered as countTurns numbers them', () => {
    expect(coveredTurns(thread, thread, undefined, 1)).toEqual([
      { turn: 3, tools: ['ReadReport'], shown: true },
    ]);
    expect(coveredTurns(thread, thread, undefined, 2)).toEqual([
      { turn: 2, tools: [], shown: true },
      { turn: 3, tools: ['ReadReport'], shown: true },
    ]);
    expect(
      coveredTurns(thread, thread, 'a2', 5).map((entry) => entry.turn),
    ).toEqual([1, 2]);
  });

  it('marks a covered turn a compaction left out of what is sent', () => {
    const compacted: StoredMessage[] = [
      ...thread.slice(0, 3),
      assistant('a3', [
        { type: 'compaction', content: 'Wrote the results.' },
        call('ReadReport'),
      ]),
    ];
    expect(
      coveredTurns(compacted, fromLatestCompaction(compacted), undefined, 2),
    ).toEqual([
      { turn: 2, tools: [], shown: false },
      { turn: 3, tools: ['ReadReport'], shown: true },
    ]);
  });
});

describe('fromLatestCompaction', () => {
  const message = (
    id: string,
    role: 'user' | 'assistant',
    content: unknown[],
  ): StoredMessage => ({ id, message: { role, content } }) as StoredMessage;
  const text = (value: string) => ({ type: 'text', text: value });
  const compaction = (content: string | null) => ({
    type: 'compaction',
    content,
    encrypted_content: null,
  });

  it('starts from the latest summary, keeping the stored system prompt and dropping what it replaced', () => {
    const system: StoredMessage = {
      id: 's',
      message: { role: 'user', content: 'Be brief.' },
      isSystem: true,
    };
    const thread = [
      system,
      message('u1', 'user', [text('first')]),
      message('a1', 'assistant', [compaction('old'), text('one')]),
      message('u2', 'user', [text('second')]),
      message('a2', 'assistant', [compaction('new'), text('two')]),
      message('u3', 'user', [text('third')]),
    ];

    expect(fromLatestCompaction(thread)).toEqual([
      system,
      {
        id: 'a2:summary',
        message: { role: 'user', content: [text('new')] },
      },
      message('a2', 'assistant', [text('two')]),
      message('u3', 'user', [text('third')]),
    ]);
  });

  it('notes a compaction that returned no summary, and drops an answer it emptied', () => {
    const thread = [
      message('u1', 'user', [text('first')]),
      message('a1', 'assistant', [compaction(null)]),
      message('u2', 'user', [text('second')]),
    ];

    expect(fromLatestCompaction(thread)).toEqual([
      {
        id: 'a1:summary',
        message: {
          role: 'user',
          content: [text('Earlier context was compacted.')],
        },
      },
      message('u2', 'user', [text('second')]),
    ]);
  });

  it('leaves a thread without compaction as it is', () => {
    const thread = [message('u1', 'user', [text('first')])];

    expect(fromLatestCompaction(thread)).toEqual(thread);
  });
});
