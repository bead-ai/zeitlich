import {
  addPromptCacheControl,
  promptCacheOptionsForCall,
  resolvePromptCacheOptions,
} from './prompt-cache.ts';

import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';

function firstContentBlock(
  message: Anthropic.Messages.MessageParam,
): Record<string, unknown> {
  if (!Array.isArray(message.content)) {
    throw new Error('Expected array content');
  }
  const block = message.content[0];
  if (!block || typeof block !== 'object') {
    throw new Error('Expected content block');
  }
  return block as unknown as Record<string, unknown>;
}

function messageAt(
  messages: Anthropic.Messages.MessageParam[],
  index: number,
): Anthropic.Messages.MessageParam {
  const message = messages[index];
  if (!message) throw new Error(`Expected message at index ${String(index)}`);
  return message;
}

describe('Anthropic prompt cache helpers', () => {
  it('enables prompt caching by default', () => {
    expect(resolvePromptCacheOptions()).toEqual({});
  });

  it('can be disabled', () => {
    expect(resolvePromptCacheOptions(false)).toBeUndefined();
  });

  it('adds Bedrock-compatible block-level cache_control to the last message', () => {
    const payload = {
      messages: [{ role: 'user' as const, content: 'hello' }],
    };

    const result = addPromptCacheControl(payload);
    const block = firstContentBlock(messageAt(result.messages, 0));

    expect(block).toEqual({
      type: 'text',
      text: 'hello',
      cache_control: { type: 'ephemeral', ttl: '5m' },
    });
    expect('cache_control' in result).toBe(false);
  });

  it('marks a compaction block that ends the thread', () => {
    const payload = {
      messages: [
        { role: 'user' as const, content: 'hello' },
        {
          role: 'assistant' as const,
          content: [
            { type: 'compaction', content: 'Summary.' },
          ] as unknown as Anthropic.Messages.ContentBlockParam[],
        },
      ],
    };

    const result = addPromptCacheControl(payload);

    expect(firstContentBlock(messageAt(result.messages, 1))).toEqual({
      type: 'compaction',
      content: 'Summary.',
      cache_control: { type: 'ephemeral', ttl: '5m' },
    });
  });

  it('supports a 1h TTL', () => {
    const result = addPromptCacheControl(
      {
        messages: [
          {
            role: 'user' as const,
            content: [{ type: 'text' as const, text: 'hello' }],
          },
        ],
      },
      { ttl: '1h' },
    );

    expect(
      firstContentBlock(messageAt(result.messages, 0)).cache_control,
    ).toEqual({
      type: 'ephemeral',
      ttl: '1h',
    });
  });

  describe('while background work is pending', () => {
    const hello = {
      role: 'user' as const,
      content: [{ type: 'text' as const, text: 'hello' }],
    };
    const systemAt = (ttl: '5m' | '1h') => [
      {
        type: 'text' as const,
        text: 'You are an agent.',
        cache_control: { type: 'ephemeral' as const, ttl },
      },
    ];
    const markerOn = (system: ReturnType<typeof systemAt>) =>
      firstContentBlock(
        messageAt(
          addPromptCacheControl(
            { system, messages: [hello] },
            promptCacheOptionsForCall(
              { ttlWhileBackgroundPending: '1h' },
              { backgroundPending: true },
            ),
          ).messages,
          0,
        ),
      ).cache_control;

    it('writes the thread at the longer TTL', () => {
      expect(markerOn(systemAt('1h'))).toEqual({
        type: 'ephemeral',
        ttl: '1h',
      });
    });

    it('keeps the default TTL for a call with nothing pending', () => {
      expect(
        promptCacheOptionsForCall({ ttlWhileBackgroundPending: '1h' }, {}),
      ).toEqual({ ttlWhileBackgroundPending: '1h' });
    });

    it('keeps the default TTL behind a marker that lives 5 minutes', () => {
      expect(markerOn(systemAt('5m'))).toEqual({
        type: 'ephemeral',
        ttl: '5m',
      });
    });
  });

  describe('with a shared opening', () => {
    const marker = { type: 'ephemeral', ttl: '5m' };
    const opening: Anthropic.Messages.MessageParam = {
      role: 'user',
      content: [
        { type: 'text', text: 'file tree' },
        { type: 'text', text: 'context' },
        { type: 'text', text: 'brief' },
      ],
    };

    it('marks the block before the first message’s last, beside the end of the thread', () => {
      const first = addPromptCacheControl(
        { messages: [opening] },
        { sharedOpening: true },
      ).messages;
      const later = addPromptCacheControl(
        {
          messages: [
            opening,
            {
              role: 'assistant',
              content: [{ type: 'text', text: 'Reading.' }],
            },
            { role: 'user', content: [{ type: 'text', text: 'result' }] },
          ],
        },
        { sharedOpening: true },
      ).messages;

      expect(first[0]?.content).toEqual([
        { type: 'text', text: 'file tree' },
        { type: 'text', text: 'context', cache_control: marker },
        { type: 'text', text: 'brief', cache_control: marker },
      ]);
      expect(later[0]?.content).toEqual([
        { type: 'text', text: 'file tree' },
        { type: 'text', text: 'context', cache_control: marker },
        { type: 'text', text: 'brief' },
      ]);
      expect(later[2]?.content).toEqual([
        { type: 'text', text: 'result', cache_control: marker },
      ]);
    });

    it('marks nothing more in a first message of one block', () => {
      const messages: Anthropic.Messages.MessageParam[] = [
        { role: 'user', content: [{ type: 'text', text: 'brief' }] },
      ];

      expect(
        addPromptCacheControl({ messages }, { sharedOpening: true }).messages,
      ).toEqual([
        {
          role: 'user',
          content: [{ type: 'text', text: 'brief', cache_control: marker }],
        },
      ]);
    });

    it('spends the last breakpoint on the opening when only one is left', () => {
      const cacheControl = { type: 'ephemeral' as const };
      const result = addPromptCacheControl(
        {
          system: [
            { type: 'text' as const, text: 'one', cache_control: cacheControl },
            { type: 'text' as const, text: 'two', cache_control: cacheControl },
            {
              type: 'text' as const,
              text: 'three',
              cache_control: cacheControl,
            },
          ],
          messages: [opening],
        },
        { sharedOpening: true },
      );

      expect(result.messages[0]?.content).toEqual([
        { type: 'text', text: 'file tree' },
        { type: 'text', text: 'context', cache_control: marker },
        { type: 'text', text: 'brief' },
      ]);
    });
  });

  it('does not add a fifth cache breakpoint', () => {
    const cacheControl = { type: 'ephemeral' as const };
    const result = addPromptCacheControl({
      system: [
        { type: 'text' as const, text: 'system', cache_control: cacheControl },
      ],
      tools: [
        {
          name: 'tool',
          description: 'A test tool',
          input_schema: { type: 'object', properties: {} },
          cache_control: cacheControl,
        },
      ],
      messages: [
        {
          role: 'user' as const,
          content: [
            { type: 'text' as const, text: '1', cache_control: cacheControl },
            { type: 'text' as const, text: '2', cache_control: cacheControl },
            { type: 'text' as const, text: 'latest' },
          ],
        },
      ],
    });

    const latest = (
      messageAt(result.messages, 0).content as unknown as Record<
        string,
        unknown
      >[]
    )[2];
    expect(latest?.cache_control).toBeUndefined();
  });

  it('preserves an existing cache marker on the last cacheable block', () => {
    const cacheControl = { type: 'ephemeral' as const, ttl: '1h' as const };
    const payload = {
      messages: [
        {
          role: 'user' as const,
          content: [
            {
              type: 'text' as const,
              text: 'hello',
              cache_control: cacheControl,
            },
          ],
        },
      ],
    };

    const result = addPromptCacheControl(payload, { ttl: '5m' });

    expect(result).toBe(payload);
    expect(
      firstContentBlock(messageAt(result.messages, 0)).cache_control,
    ).toEqual(cacheControl);
  });
});
