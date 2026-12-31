import { createFakeRedis } from '../../lib/thread/test-utils.ts';
import {
  appendToCallerThread,
  withAutoAppend,
} from '../../lib/tool-router/auto-append.ts';
import type { RouterContext } from '../../lib/tool-router/types.ts';
import { createAnthropicAdapter } from './anthropic/activities.ts';
import { createGoogleGenAiAdapter } from './google-genai/activities.ts';
import { createOpenAiAdapter } from './openai/activities.ts';

import { describe, expect, it, vi } from 'vitest';

const adapters = {
  anthropic: createAnthropicAdapter,
  openai: createOpenAiAdapter,
  googleGenai: createGoogleGenAiAdapter,
};

describe.each(Object.entries(adapters))(
  '%s tool activity persistence',
  (_name, createAdapter) => {
    const context: RouterContext = {
      threadId: 'thread',
      threadKey: 'custom',
      toolCallId: 'call',
      toolName: 'Read',
      assistantMessageId: 'assistant',
    };

    it('saves a result by default and deduplicates a rerun of the tool activity', async () => {
      const redis = createFakeRedis();
      const adapter = createAdapter({
        redis: redis,
        client: {} as never,
      });
      const activities = Object.values(adapter.createActivities());
      const initialize = activities[0] as (
        id: string,
        key?: string,
      ) => Promise<void>;
      await initialize('thread', 'custom');
      const handler = vi.fn(async () => ({
        toolResponse: 'response',
        data: { value: 1 },
        usage: { inputTokens: 2 },
      }));
      // A string is a valid response for all three providers.
      const wrapped = adapter.wrapHandler(handler);
      const first = await wrapped({}, context);
      const second = await wrapped({}, context);
      expect(handler).toHaveBeenCalledTimes(2);
      expect(first).toMatchObject({
        toolResponse: 'response',
        data: { value: 1 },
        resultAppended: true,
        usage: { inputTokens: 2 },
      });
      expect(first.resultMessageId).toBe(second.resultMessageId);
      expect(await redis.lLen('custom:thread:thread')).toBe(1);
    });

    it('replaces saved content when a rerun returns different data and state', async () => {
      const redis = createFakeRedis();
      const adapter = createAdapter({
        redis: redis,
        client: {} as never,
      });
      const initialize = Object.values(adapter.createActivities())[0] as (
        id: string,
        key?: string,
      ) => Promise<void>;
      await initialize('thread', 'custom');
      let attempt = 0;
      const wrapped = adapter.wrapHandler(async () => {
        attempt++;
        return {
          toolResponse: `attempt-${attempt}`,
          data: { value: attempt },
          stateUpdate: { value: attempt },
        };
      });
      await wrapped({}, context);
      const successful = await wrapped({}, context);
      expect(successful).toMatchObject({
        toolResponse: 'attempt-2',
        data: { value: 2 },
        stateUpdate: { value: 2 },
      });
      const messages = await redis.lRange('custom:thread:thread', 0, -1);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain('attempt-2');
      expect(messages[0]).not.toContain('attempt-1');
    });

    it('lets the workflow attach file-change notices before saving', async () => {
      const redis = createFakeRedis();
      const adapter = createAdapter({
        redis: redis,
        client: {} as never,
      });
      const result = await adapter.wrapHandler(async () => ({
        toolResponse: 'response',
        data: null,
      }))({}, { ...context, deferToolResultAppend: true });
      expect(result.resultAppended).toBeUndefined();
      expect(await redis.lLen('custom:thread:thread')).toBe(0);
    });

    it('does not append rewinding tool results', async () => {
      const redis = createFakeRedis();
      const adapter = createAdapter({
        redis: redis,
        client: {} as never,
      });
      const result = await adapter.wrapHandler(async () => ({
        toolResponse: 'rewind',
        data: null,
        rewind: true,
      }))({}, context);
      expect(result.rewind).toBe(true);
      expect(await redis.lLen('custom:thread:thread')).toBe(0);
    });

    it('preserves explicit large-response stripping without a second append', async () => {
      const redis = createFakeRedis();
      const adapter = createAdapter({
        redis: redis,
        client: {} as never,
      });
      const initialize = Object.values(adapter.createActivities())[0] as (
        id: string,
        key?: string,
      ) => Promise<void>;
      await initialize('thread', 'custom');
      const append = vi.fn();
      const wrapped = withAutoAppend<unknown, null, RouterContext, unknown>(
        append,
        adapter.wrapHandler(async () => ({
          toolResponse: 'large response',
          data: null,
        })),
      );
      const result = await wrapped({}, context);
      expect(append).not.toHaveBeenCalled();
      expect(result.toolResponse).toBe('Response appended via withAutoAppend');
      expect(await redis.lLen('custom:thread:thread')).toBe(1);
    });
  },
);

describe('appendToCallerThread', () => {
  const context: RouterContext = {
    threadId: 'thread',
    threadKey: 'custom',
    toolCallId: 'call',
    toolName: 'Read',
    assistantMessageId: 'assistant',
  };

  const setup = async (threadOn: 'anthropic' | 'googleGenAI') => {
    const redis = createFakeRedis();
    const anthropic = createAnthropicAdapter({ redis });
    const google = createGoogleGenAiAdapter({ redis, client: {} as never });
    const openai = createOpenAiAdapter({ redis });
    const initialize = Object.values(
      (threadOn === 'anthropic' ? anthropic : google).createActivities(),
    )[0] as (id: string, key?: string) => Promise<void>;
    await initialize('thread', 'custom');
    const read = withAutoAppend(
      appendToCallerThread([anthropic, google, openai], anthropic),
      async () => ({ toolResponse: 'pages', data: null }),
    );
    const stored = async () =>
      (await redis.lRange('custom:thread:thread', 0, -1)).map(
        (raw) => JSON.parse(raw) as Record<string, unknown>,
      );
    return { read, stored };
  };

  it("saves a result in the shape of the caller's thread", async () => {
    const { read, stored } = await setup('googleGenAI');
    await read({}, { ...context, threadAdapter: 'googleGenAI' });
    const [item] = await stored();
    expect(item).toHaveProperty('content.role', 'user');
    expect(item).not.toHaveProperty('message');
  });

  it('saves through the fallback when the call names no adapter', async () => {
    const { read, stored } = await setup('anthropic');
    await read({}, context);
    const [item] = await stored();
    expect(item).toHaveProperty('message.role', 'user');
  });

  it('refuses an adapter it was not given', async () => {
    const { read, stored } = await setup('anthropic');
    await expect(
      read({}, { ...context, threadAdapter: 'langChain' }),
    ).rejects.toThrow('No tool-result sink for thread adapter "langChain"');
    expect(await stored()).toEqual([]);
  });
});
