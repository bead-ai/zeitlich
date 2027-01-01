import type { ThreadStreamMessage } from '../../../lib/stream/types.ts';
import { storedMessageFromStream } from './stream-message.ts';
import type { StoredMessage } from './thread-manager.ts';
import { createAnthropicThreadManager } from './thread-manager.ts';
import { readAnthropicTranscript } from './transcript.ts';

import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';

function createMockRedis(stored: StoredMessage[]) {
  return {
    exists: vi.fn().mockResolvedValue(1),
    lRange: vi.fn().mockResolvedValue(stored.map((m) => JSON.stringify(m))),
    del: vi.fn().mockResolvedValue(1),
    set: vi.fn().mockResolvedValue('OK'),
    rPush: vi.fn().mockResolvedValue(1),
    expire: vi.fn().mockResolvedValue(1),
    eval: vi.fn().mockResolvedValue(1),
  };
}

const systemMsg: StoredMessage = {
  id: 'sys-1',
  message: { role: 'user', content: 'You are helpful.' },
  isSystem: true,
};

const userMsg: StoredMessage = {
  id: 'msg-1',
  message: { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
};

const assistantMsg: StoredMessage = {
  id: 'msg-2',
  message: {
    role: 'assistant',
    content: [{ type: 'text', text: 'Hi there!' }],
  },
};

describe('Anthropic thread manager hooks', () => {
  describe('onPrepareMessage', () => {
    it('transforms stored messages before system extraction and merge', async () => {
      const hook = vi.fn((msg: StoredMessage) => {
        if (msg.isSystem) return msg;
        const firstBlock = (msg.message.content as Array<{ text: string }>)[0];
        return {
          ...msg,
          message: {
            ...msg.message,
            content: [
              { type: 'text' as const, text: `[modified] ${firstBlock?.text}` },
            ],
          },
        };
      });

      const redis = createMockRedis([systemMsg, userMsg, assistantMsg]);
      const tm = createAnthropicThreadManager({
        redis: redis as never,
        threadId: 't1',
        hooks: { onPrepareMessage: hook },
      });

      const { messages, system } = await tm.prepareForInvocation();

      expect(hook).toHaveBeenCalledTimes(3);
      expect(hook).toHaveBeenCalledWith(systemMsg, 0, [
        systemMsg,
        userMsg,
        assistantMsg,
      ]);
      expect(system).toBe('You are helpful.');
      expect(messages[0]?.content).toEqual([
        { type: 'text', text: '[modified] Hello' },
      ]);
      expect(messages[1]?.content).toEqual([
        { type: 'text', text: '[modified] Hi there!' },
      ]);
    });

    it('is not called when not configured', async () => {
      const redis = createMockRedis([userMsg]);
      const tm = createAnthropicThreadManager({
        redis: redis as never,
        threadId: 't1',
      });

      const { messages } = await tm.prepareForInvocation();
      expect(messages).toHaveLength(1);
    });
  });

  describe('onPreparedMessage', () => {
    it('transforms SDK-native messages after merge', async () => {
      const hook = vi.fn((msg) => ({
        ...msg,
        content: [{ type: 'text' as const, text: '[post] done' }],
      }));

      const redis = createMockRedis([userMsg, assistantMsg]);
      const tm = createAnthropicThreadManager({
        redis: redis as never,
        threadId: 't1',
        hooks: { onPreparedMessage: hook },
      });

      const { messages } = await tm.prepareForInvocation();

      expect(hook).toHaveBeenCalledTimes(2);
      expect(messages[0]?.content).toEqual([
        { type: 'text', text: '[post] done' },
      ]);
    });

    it('receives the full prepared messages array', async () => {
      const hook = vi.fn((msg) => msg);

      const redis = createMockRedis([userMsg, assistantMsg]);
      const tm = createAnthropicThreadManager({
        redis: redis as never,
        threadId: 't1',
        hooks: { onPreparedMessage: hook },
      });

      await tm.prepareForInvocation();

      const args = hook.mock.calls[0] as unknown as [
        unknown,
        number,
        unknown[],
      ];
      expect(args[2]).toHaveLength(2);
    });
  });

  describe('both hooks combined', () => {
    it('runs onPrepareMessage before onPreparedMessage', async () => {
      const order: string[] = [];

      const redis = createMockRedis([userMsg]);
      const tm = createAnthropicThreadManager({
        redis: redis as never,
        threadId: 't1',
        hooks: {
          onPrepareMessage: (msg) => {
            order.push('pre');
            return msg;
          },
          onPreparedMessage: (msg) => {
            order.push('post');
            return msg;
          },
        },
      });

      await tm.prepareForInvocation();
      expect(order).toEqual(['pre', 'post']);
    });
  });
});

describe('Anthropic thread manager prefixes', () => {
  const appended = (redis: ReturnType<typeof createMockRedis>) => {
    const appendOptions = redis.eval.mock.calls[0]?.[1] as
      | { arguments: string[] }
      | undefined;
    return JSON.parse(appendOptions?.arguments[1] ?? 'null') as StoredMessage;
  };

  it('puts a tool result prefix in a text block ahead of structured content', async () => {
    const redis = createMockRedis([]);
    const tm = createAnthropicThreadManager({
      redis: redis as never,
      threadId: 't1',
    });

    await tm.appendToolResult(
      'result-1',
      'toolu_1',
      'read',
      { ok: true },
      'files changed',
    );

    expect(appended(redis).message.content).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 'toolu_1',
        content: [
          { type: 'text', text: 'files changed', modelOnly: true },
          { type: 'text', text: '{"ok":true}' },
        ],
      },
    ]);
  });

  it('puts a user message prefix in a text block ahead of the content', async () => {
    const redis = createMockRedis([]);
    const tm = createAnthropicThreadManager({
      redis: redis as never,
      threadId: 't1',
    });

    await tm.appendUserMessage('msg-1', 'Hello', { prefix: 'files changed' });

    expect(appended(redis).message.content).toEqual([
      { type: 'text', text: 'files changed', modelOnly: true },
      { type: 'text', text: 'Hello' },
    ]);
  });

  it('marks every block of a model-only message and sends none of the marks', async () => {
    const redis = createMockRedis([]);
    const tm = createAnthropicThreadManager({
      redis: redis as never,
      threadId: 't1',
    });

    await tm.appendUserMessage('msg-1', 'Keep going.', { modelOnly: true });
    const stored = appended(redis);
    expect(stored.message.content).toEqual([
      { type: 'text', text: 'Keep going.', modelOnly: true },
    ]);

    const prepared = await tm.prepareForInvocation([stored]);
    expect(prepared.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Keep going.' }] },
    ]);
  });
});

describe('Anthropic thread manager call usage', () => {
  it('stores the call usage on the assistant message and never sends it', async () => {
    const usage = { inputTokens: 12, outputTokens: 3, cachedReadTokens: 900 };
    const redis = createMockRedis([]);
    const threadManager = createAnthropicThreadManager({
      redis: redis as never,
      threadId: 't1',
    });

    await threadManager.appendAssistantMessage(
      'msg-2',
      [{ type: 'text', text: 'Hi there!', citations: null }],
      { usage, model: 'anthropic:claude-test' },
    );

    const appendOptions = redis.eval.mock.calls[0]?.[1] as
      | { arguments: string[] }
      | undefined;
    const stored = JSON.parse(
      appendOptions?.arguments[1] ?? 'null',
    ) as StoredMessage;
    expect(stored.usage).toEqual(usage);
    expect(stored.model).toBe('anthropic:claude-test');
    expect(stored.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const { messages } = await createAnthropicThreadManager({
      redis: createMockRedis([userMsg, stored]) as never,
      threadId: 't1',
    }).prepareForInvocation();
    expect(messages[1]).toEqual({
      role: 'assistant',
      content: [{ type: 'text', text: 'Hi there!', citations: null }],
    });
  });

  it('stores createdAt on user messages and never sends it to the model', async () => {
    vi.useFakeTimers();
    const fixedTime = '2026-12-07T15:51:00.000Z';
    vi.setSystemTime(new Date(fixedTime));
    try {
      const redis = createMockRedis([]);
      const threadManager = createAnthropicThreadManager({
        redis: redis as never,
        threadId: 't1',
      });

      await threadManager.appendUserMessage('msg-1', 'Hello');

      const appendOptions = redis.eval.mock.calls[0]?.[1] as
        | { arguments: string[] }
        | undefined;
      const stored = JSON.parse(
        appendOptions?.arguments[1] ?? 'null',
      ) as StoredMessage;
      expect(stored.createdAt).toBe(fixedTime);

      const { messages } = await createAnthropicThreadManager({
        redis: createMockRedis([stored]) as never,
        threadId: 't1',
      }).prepareForInvocation();
      expect(messages[0]).toEqual({
        role: 'user',
        content: [{ type: 'text', text: 'Hello' }],
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('storedMessageFromStream', () => {
  async function storedBy(
    append: (
      thread: ReturnType<typeof createAnthropicThreadManager>,
    ) => Promise<void>,
  ): Promise<StoredMessage> {
    const evalCall = vi.fn().mockResolvedValue(1);
    const thread = createAnthropicThreadManager({
      redis: {
        exists: vi.fn().mockResolvedValue(1),
        lRange: vi.fn().mockResolvedValue([]),
        del: vi.fn().mockResolvedValue(0),
        set: vi.fn().mockResolvedValue('OK'),
        expire: vi.fn().mockResolvedValue(1),
        eval: evalCall,
      } as never,
      threadId: 'thread-1',
    });
    await append(thread);
    const [, { arguments: args }] = evalCall.mock.lastCall as [
      unknown,
      { arguments: string[] },
    ];
    return JSON.parse(args[1]) as StoredMessage;
  }

  const Base = {
    kind: 'message',
    threadId: 'thread-1',
    createdAt: '2026-12-07T15:51:00.000Z',
    at: '2026-12-07T15:52:30.000Z',
  } as const;

  it('builds the envelope the store holds, for every role', async () => {
    const response = {
      content: [
        { type: 'text', text: 'Checking.', citations: null },
        { type: 'tool_use', id: 'call-1', name: 'get_org', input: {} },
      ],
    } as unknown as Anthropic.Messages.Message;
    const cases: [
      ThreadStreamMessage,
      (
        thread: ReturnType<typeof createAnthropicThreadManager>,
      ) => Promise<void>,
    ][] = [
      [
        {
          ...Base,
          messageId: 'h',
          role: 'human',
          content: 'Hi',
          prefix: 'P',
        },
        (thread) =>
          thread.appendUserMessage('h', 'Hi', {
            prefix: 'P',
            createdAt: Base.createdAt,
          }),
      ],
      [
        { ...Base, messageId: 's', role: 'system', content: 'Be brief.' },
        (thread) =>
          thread.appendSystemMessage('s', 'Be brief.', Base.createdAt),
      ],
      [
        { ...Base, messageId: 'a', role: 'assistant', content: response },
        (thread) =>
          thread.appendAssistantMessage('a', response.content, {
            createdAt: Base.createdAt,
          }),
      ],
      [
        {
          ...Base,
          messageId: 't',
          role: 'tool',
          content: { rows: 2 },
          toolCallId: 'call-1',
          toolName: 'get_org',
          prefix: 'Files changed.',
        },
        (thread) =>
          thread.appendToolResult(
            't',
            'call-1',
            'get_org',
            { rows: 2 },
            'Files changed.',
            { createdAt: Base.createdAt },
          ),
      ],
    ];

    for (const [message, append] of cases) {
      expect(storedMessageFromStream(message)).toEqual(await storedBy(append));
    }
  });

  it('omits createdAt when the stream message carries no createdAt', () => {
    const built = storedMessageFromStream({
      kind: 'message',
      threadId: 'thread-1',
      at: '2026-12-07T15:52:30.000Z',
      messageId: 'h',
      role: 'human',
      content: 'Hi',
    });
    expect(built).not.toBeNull();
    expect(built).not.toHaveProperty('createdAt');
  });

  it('builds nothing from an item the stream truncated', () => {
    expect(
      storedMessageFromStream({
        ...Base,
        messageId: 't',
        role: 'tool',
        toolCallId: 'call-1',
        truncated: { bytes: 40_000, preview: '{"rows":' },
      }),
    ).toBeNull();
  });
});

describe('readAnthropicTranscript', () => {
  it('decodes the stored envelope into steps', () => {
    const steps = readAnthropicTranscript([
      {
        id: 's',
        message: { role: 'user', content: 'Be brief.' },
        isSystem: true,
      },
      {
        id: 'h',
        message: { role: 'user', content: [{ type: 'text', text: 'Do it.' }] },
      },
      {
        id: 'a1',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hmm hmm', signature: 'x' },
            { type: 'redacted_thinking', data: 'opaque' },
            { type: 'text', text: 'Reading.' },
            {
              type: 'tool_use',
              id: 'toolu_1',
              name: 'Read',
              input: { path: '/a' },
            },
          ],
        },
      },
      {
        id: 't1',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_1',
              content: [{ type: 'text', text: 'file body' }],
              is_error: true,
            },
          ],
        },
      },
      'not json at all',
    ]);
    expect(steps).toEqual([
      { messageId: 's', kind: 'system', text: 'Be brief.' },
      { messageId: 'h', kind: 'human', text: 'Do it.' },
      {
        messageId: 'a1',
        kind: 'assistant',
        text: 'Reading.',
        thinking: 'hmm hmm\n[redacted thinking]',
        toolCalls: [{ id: 'toolu_1', name: 'Read', args: { path: '/a' } }],
      },
      {
        messageId: 't1',
        kind: 'tool.result',
        toolCallId: 'toolu_1',
        value: 'file body',
        isError: true,
      },
      { kind: 'unreadable', text: 'not json at all' },
    ]);
  });

  it('shows a compaction as a system step before the answer it came with', () => {
    const steps = readAnthropicTranscript([
      {
        id: 'a',
        message: {
          role: 'assistant',
          content: [
            { type: 'compaction', content: 'Earlier work.' },
            { type: 'text', text: 'Next.' },
          ],
        },
      },
    ]);
    expect(steps).toEqual([
      {
        messageId: 'a',
        kind: 'system',
        text: '[context compacted]\nEarlier work.',
      },
      { messageId: 'a', kind: 'assistant', text: 'Next.', toolCalls: [] },
    ]);
  });

  it('shows an operator directive that carries no text', () => {
    const steps = readAnthropicTranscript([
      {
        id: 'd',
        message: {
          role: 'user',
          content: [],
          output_config: { effort: 'low' },
        },
        isSystem: true,
      },
    ]);
    expect(steps).toEqual([
      {
        messageId: 'd',
        kind: 'system',
        text: '[output_config: {"effort":"low"}]',
      },
    ]);
  });
});
