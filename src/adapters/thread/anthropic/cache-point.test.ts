import { createFakeRedis } from '../../../lib/thread/test-utils.ts';
import { translateCachePoints } from './cache-point.ts';
import {
  createAnthropicThreadManager,
  type StoredMessage,
} from './thread-manager.ts';

import { describe, expect, it } from 'vitest';

const CachePoint = { type: 'cachePoint', cachePoint: { type: 'default' } };
const Ephemeral = { type: 'ephemeral', ttl: '5m' };

const prepare = translateCachePoints;

describe('translateCachePoints — system prompt', () => {
  it('turns the breakpoint into cache_control on the block it followed', () => {
    const result = prepare({
      id: 'system-1',
      isSystem: true,
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'role' },
          { type: 'text', text: 'task' },
          CachePoint,
        ] as never,
      },
    });

    expect(result.message.content).toEqual([
      { type: 'text', text: 'role' },
      { type: 'text', text: 'task', cache_control: Ephemeral },
    ]);
  });

  it('leaves an existing cache_control in place', () => {
    const result = prepare({
      id: 'system-1',
      isSystem: true,
      message: {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'task',
            cache_control: { type: 'ephemeral' },
          },
          CachePoint,
        ] as never,
      },
    });

    expect(result.message.content).toEqual([
      { type: 'text', text: 'task', cache_control: { type: 'ephemeral' } },
    ]);
  });

  it('drops a leading breakpoint that marks nothing', () => {
    const result = prepare({
      id: 'system-1',
      isSystem: true,
      message: {
        role: 'user',
        content: [CachePoint, { type: 'text', text: 'task' }] as never,
      },
    });

    expect(result.message.content).toEqual([{ type: 'text', text: 'task' }]);
  });
});

describe('translateCachePoints — conversation', () => {
  it('drops breakpoints from a human message', () => {
    const result = prepare({
      id: 'msg-1',
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'context' }, CachePoint] as never,
      },
    });

    expect(result.message.content).toEqual([{ type: 'text', text: 'context' }]);
  });

  it('drops breakpoints nested in a tool result', () => {
    const result = prepare({
      id: 'msg-1',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [{ type: 'text', text: 'Plan mode exited' }, CachePoint],
          },
        ] as never,
      },
    });

    expect(result.message.content).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 'toolu_1',
        content: [{ type: 'text', text: 'Plan mode exited' }],
      },
    ]);
  });
});

describe('translateCachePoints — messages it must not touch', () => {
  it('returns the same object when there is no breakpoint', () => {
    const stored: StoredMessage = {
      id: 'msg-1',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'thinking out loud' }] as never,
      },
    };

    expect(prepare(stored)).toBe(stored);
  });

  it('returns the same object for string content', () => {
    const stored: StoredMessage = {
      id: 'msg-1',
      message: { role: 'user', content: 'plain text' },
    };

    expect(prepare(stored)).toBe(stored);
  });

  it('leaves other content blocks untouched', () => {
    const result = prepare({
      id: 'msg-1',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hmm', signature: 'sig' },
          { type: 'tool_use', id: 'toolu_1', name: 'ReadFile', input: {} },
          CachePoint,
        ] as never,
      },
    });

    expect(result.message.content).toEqual([
      { type: 'thinking', thinking: 'hmm', signature: 'sig' },
      { type: 'tool_use', id: 'toolu_1', name: 'ReadFile', input: {} },
    ]);
  });
});

describe('prepareForInvocation', () => {
  it('sends stored breakpoints as cache_control on the system prompt and nowhere else', async () => {
    const thread = createAnthropicThreadManager({
      redis: createFakeRedis(),
      threadId: 'thread-1',
    });
    await thread.appendSystemMessage('system-1', [
      { type: 'text', text: 'role' },
      CachePoint,
    ] as never);
    await thread.appendUserMessage('msg-1', [
      { type: 'text', text: 'context' },
      CachePoint,
    ] as never);

    const prepared = await thread.prepareForInvocation();

    expect(prepared.system).toEqual([
      { type: 'text', text: 'role', cache_control: Ephemeral },
    ]);
    expect(JSON.stringify(prepared.messages)).not.toContain('cachePoint');
  });
});
