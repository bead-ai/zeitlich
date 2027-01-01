import type { StoredContent } from './thread-manager.ts';
import {
  createGoogleGenAiThreadManager,
  elideInlineDataParts,
} from './thread-manager.ts';
import { readGoogleGenAiTranscript } from './transcript.ts';

import type { Content } from '@google/genai';
import { describe, expect, it, vi } from 'vitest';

function createMockRedis(stored: StoredContent[]) {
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

const systemContent: StoredContent = {
  id: 'sys-1',
  content: { role: 'system', parts: [{ text: 'You are helpful.' }] },
};

const userContent: StoredContent = {
  id: 'msg-1',
  content: { role: 'user', parts: [{ text: 'Hello' }] },
};

const modelContent: StoredContent = {
  id: 'msg-2',
  content: { role: 'model', parts: [{ text: 'Hi there!' }] },
};

describe('Google GenAI thread manager system message', () => {
  it('stores Converse text blocks as parts and drops cache points', async () => {
    const redis = createMockRedis([]);
    const tm = createGoogleGenAiThreadManager({
      redis: redis as never,
      threadId: 't1',
    });

    await tm.appendSystemMessage('sys-1', [
      { type: 'text', text: '<role>R</role>' },
      { type: 'cachePoint', cachePoint: { type: 'default' } },
      { type: 'text', text: '<rules>Rules.</rules>' },
    ] as never);

    const appendOptions = redis.eval.mock.calls[0]?.[1] as
      | { arguments: string[] }
      | undefined;
    const stored = JSON.parse(
      appendOptions?.arguments[1] ?? 'null',
    ) as StoredContent;
    expect(stored.content.parts).toEqual([
      { text: '<role>R</role>' },
      { text: '<rules>Rules.</rules>' },
    ]);
  });
});

describe('Google GenAI thread manager tool responses', () => {
  it('wraps text and media in exactly one function response part', async () => {
    const redis = createMockRedis([]);
    const tm = createGoogleGenAiThreadManager({
      redis: redis as never,
      threadId: 't1',
    });

    await tm.appendToolResult('result-1', 'call-1', 'capture_screenshot', [
      {
        inlineData: {
          data: 'base64-image',
          mimeType: 'image/png',
        },
      },
      { text: 'Screenshot captured.' },
    ]);

    const appendOptions = redis.eval.mock.calls[0]?.[1] as
      | { arguments: string[] }
      | undefined;
    const stored = JSON.parse(
      appendOptions?.arguments[1] ?? 'null',
    ) as StoredContent;

    expect(stored.content.parts).toEqual([
      {
        functionResponse: {
          id: 'call-1',
          name: 'capture_screenshot',
          response: { output: 'Screenshot captured.' },
          parts: [
            {
              inlineData: {
                data: 'base64-image',
                mimeType: 'image/png',
              },
            },
          ],
        },
      },
    ]);
  });

  const preparedAfter = async (
    append: (
      tm: ReturnType<typeof createGoogleGenAiThreadManager>,
    ) => Promise<void>,
  ) => {
    const redis = createMockRedis([]);
    await append(
      createGoogleGenAiThreadManager({ redis: redis as never, threadId: 't1' }),
    );
    const appendOptions = redis.eval.mock.calls[0]?.[1] as
      | { arguments: string[] }
      | undefined;
    const stored = JSON.parse(
      appendOptions?.arguments[1] ?? 'null',
    ) as StoredContent;
    const { contents } = await createGoogleGenAiThreadManager({
      redis: createMockRedis([stored]) as never,
      threadId: 't1',
    }).prepareForInvocation();
    return { stored, contents };
  };

  it('keeps a prefix beside the response and sends it as the first field', async () => {
    const { stored, contents } = await preparedAfter((tm) =>
      tm.appendToolResult(
        'result-1',
        'call-1',
        'read',
        'file body',
        'files changed',
      ),
    );
    expect(stored.notice).toBe('files changed');
    expect(contents[0]?.parts).toEqual([
      {
        functionResponse: {
          id: 'call-1',
          name: 'read',
          response: { notice: 'files changed', result: 'file body' },
        },
      },
    ]);
  });

  it('nests a response that has its own notice under the prefix', async () => {
    const { contents } = await preparedAfter((tm) =>
      tm.appendToolResult(
        'result-1',
        'call-1',
        'export',
        { notice: 'Export complete' },
        'files changed',
      ),
    );
    expect(contents[0]?.parts?.[0]?.functionResponse?.response).toEqual({
      notice: 'files changed',
      result: { notice: 'Export complete' },
    });
  });

  it('elides nested response images without removing the function response', () => {
    expect(
      elideInlineDataParts([
        {
          functionResponse: {
            id: 'call-1',
            name: 'capture_screenshot',
            response: { output: 'Screenshot captured.' },
            parts: [
              {
                inlineData: {
                  data: 'base64-image',
                  mimeType: 'image/png',
                },
              },
            ],
          },
        },
      ]),
    ).toEqual([
      {
        functionResponse: {
          id: 'call-1',
          name: 'capture_screenshot',
          response: { output: 'Screenshot captured. (image elided)' },
        },
      },
    ]);
  });
});

describe('Google GenAI thread manager hooks', () => {
  describe('onPrepareMessage', () => {
    it('transforms stored messages before system extraction and merge', async () => {
      const hook = vi.fn((msg: StoredContent) => {
        if (msg.content.role === 'system') return msg;
        return {
          ...msg,
          content: {
            ...msg.content,
            parts: [
              { text: `[modified] ${msg.content.parts?.[0]?.text ?? ''}` },
            ],
          },
        };
      });

      const redis = createMockRedis([systemContent, userContent, modelContent]);
      const tm = createGoogleGenAiThreadManager({
        redis: redis as never,
        threadId: 't1',
        hooks: { onPrepareMessage: hook },
      });

      const { contents, systemInstruction } = await tm.prepareForInvocation();

      expect(hook).toHaveBeenCalledTimes(3);
      expect(hook).toHaveBeenCalledWith(systemContent, 0, [
        systemContent,
        userContent,
        modelContent,
      ]);
      expect(systemInstruction).toEqual([{ text: 'You are helpful.' }]);
      expect(contents[0]?.parts?.[0]?.text).toBe('[modified] Hello');
      expect(contents[1]?.parts?.[0]?.text).toBe('[modified] Hi there!');
    });

    it('is not called when not configured', async () => {
      const redis = createMockRedis([userContent]);
      const tm = createGoogleGenAiThreadManager({
        redis: redis as never,
        threadId: 't1',
      });

      const { contents } = await tm.prepareForInvocation();
      expect(contents).toHaveLength(1);
      expect(contents[0]?.parts?.[0]?.text).toBe('Hello');
    });
  });

  describe('onPreparedMessage', () => {
    it('transforms SDK-native Content after merge', async () => {
      const hook = vi.fn((msg: Content) => ({
        ...msg,
        parts: [{ text: `[post] ${msg.parts?.[0]?.text ?? ''}` }],
      }));

      const redis = createMockRedis([userContent, modelContent]);
      const tm = createGoogleGenAiThreadManager({
        redis: redis as never,
        threadId: 't1',
        hooks: { onPreparedMessage: hook },
      });

      const { contents } = await tm.prepareForInvocation();

      expect(hook).toHaveBeenCalledTimes(2);
      expect(contents[0]?.parts?.[0]?.text).toBe('[post] Hello');
      expect(contents[1]?.parts?.[0]?.text).toBe('[post] Hi there!');
    });

    it('receives the full prepared contents array', async () => {
      const hook = vi.fn((msg: Content) => msg);

      const redis = createMockRedis([userContent, modelContent]);
      const tm = createGoogleGenAiThreadManager({
        redis: redis as never,
        threadId: 't1',
        hooks: { onPreparedMessage: hook },
      });

      await tm.prepareForInvocation();

      const args = hook.mock.calls[0] as unknown as [
        Content,
        number,
        Content[],
      ];
      expect(args[2]).toHaveLength(2);
    });
  });

  describe('both hooks combined', () => {
    it('runs onPrepareMessage before onPreparedMessage', async () => {
      const order: string[] = [];

      const redis = createMockRedis([userContent]);
      const tm = createGoogleGenAiThreadManager({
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

    it('onPreparedMessage sees results of onPrepareMessage', async () => {
      const redis = createMockRedis([userContent]);
      const tm = createGoogleGenAiThreadManager({
        redis: redis as never,
        threadId: 't1',
        hooks: {
          onPrepareMessage: (msg) => ({
            ...msg,
            content: { ...msg.content, parts: [{ text: 'replaced' }] },
          }),
          onPreparedMessage: (msg) => {
            expect(msg.parts?.[0]?.text).toBe('replaced');
            return msg;
          },
        },
      });

      const { contents } = await tm.prepareForInvocation();
      expect(contents[0]?.parts?.[0]?.text).toBe('replaced');
    });
  });
});

describe('Google GenAI thread manager call usage', () => {
  it('stores the call usage on the model message and never sends it', async () => {
    const usage = { inputTokens: 12, outputTokens: 3, cachedReadTokens: 900 };
    const redis = createMockRedis([]);
    const threadManager = createGoogleGenAiThreadManager({
      redis: redis as never,
      threadId: 't1',
    });

    await threadManager.appendModelContent('msg-2', [{ text: 'Hi there!' }], {
      usage,
      model: 'vertex:gemini-test',
    });

    const appendOptions = redis.eval.mock.calls[0]?.[1] as
      | { arguments: string[] }
      | undefined;
    const stored = JSON.parse(
      appendOptions?.arguments[1] ?? 'null',
    ) as StoredContent;
    expect(stored.usage).toEqual(usage);
    expect(stored.model).toBe('vertex:gemini-test');
    expect(stored.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const { contents } = await createGoogleGenAiThreadManager({
      redis: createMockRedis([userContent, stored]) as never,
      threadId: 't1',
    }).prepareForInvocation();
    expect(contents[1]).toEqual({
      role: 'model',
      parts: [{ text: 'Hi there!' }],
    });
  });

  it('keeps no usage when the provider reported no counts', async () => {
    const redis = createMockRedis([]);
    const threadManager = createGoogleGenAiThreadManager({
      redis: redis as never,
      threadId: 't1',
    });

    await threadManager.appendModelContent('msg-2', [{ text: 'Hi there!' }], {
      usage: {},
      model: 'vertex:gemini-test',
    });

    const appendOptions = redis.eval.mock.calls[0]?.[1] as
      | { arguments: string[] }
      | undefined;
    const stored = JSON.parse(
      appendOptions?.arguments[1] ?? 'null',
    ) as StoredContent;
    expect(stored).not.toHaveProperty('usage');
  });
});

describe('readGoogleGenAiTranscript', () => {
  it('decodes contents and parts into steps', () => {
    const steps = readGoogleGenAiTranscript([
      { id: 's', content: { role: 'system', parts: [{ text: 'Be brief.' }] } },
      { id: 'h', content: { role: 'user', parts: [{ text: 'Do it.' }] } },
      {
        id: 'a1',
        content: {
          role: 'model',
          parts: [
            { text: 'secret plan', thought: true },
            { text: 'Reading.' },
            {
              functionCall: { id: 'fc_1', name: 'Read', args: { path: '/a' } },
            },
          ],
        },
      },
      {
        id: 't1',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'fc_1',
                name: 'Read',
                response: { output: 'file body' },
              },
            },
          ],
        },
      },
    ]);
    expect(steps).toEqual([
      { messageId: 's', kind: 'system', text: 'Be brief.' },
      { messageId: 'h', kind: 'human', text: 'Do it.' },
      {
        messageId: 'a1',
        kind: 'assistant',
        text: 'Reading.',
        thinking: 'secret plan',
        toolCalls: [{ id: 'fc_1', name: 'Read', args: { path: '/a' } }],
      },
      {
        messageId: 't1',
        kind: 'tool.result',
        toolCallId: 'fc_1',
        toolName: 'Read',
        value: 'file body',
      },
    ]);
  });

  it("unwraps a string result, so the session's error payloads stay readable", () => {
    const error = JSON.stringify({
      error: 'Invalid tool call for "Nope": Tool Nope not found',
    });
    const [step] = readGoogleGenAiTranscript([
      {
        id: 't2',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'fc_2',
                name: 'Nope',
                response: { result: error },
              },
            },
          ],
        },
      },
    ]);
    expect(step).toEqual({
      messageId: 't2',
      kind: 'tool.result',
      toolCallId: 'fc_2',
      toolName: 'Nope',
      value: error,
    });
  });
});
