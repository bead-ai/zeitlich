/**
 * A Redis reply that means "not now" must leave a thread activity as
 * `redis.unavailable`, on every adapter. A raw throw is what the activity
 * interceptor stamps `temporal.defect`.
 */

import { decodeFailure } from '../../errors-temporal/index.ts';
import { RedisLockBusy } from '../../shared/errors/index.ts';

import { createAnthropicAdapter } from './anthropic/activities.ts';
import { createGoogleGenAiAdapter } from './google-genai/activities.ts';
import { createOpenAiAdapter } from './openai/activities.ts';

import { ApplicationFailure } from '@temporalio/common';
import { describe, expect, it, vi } from 'vitest';

const FAILOVER_READONLY =
  "READONLY You can't write against a read only replica";

function redisThatRejects(error: unknown) {
  return {
    lRange: vi.fn(async () => []),
    del: vi.fn(async () => {
      throw error;
    }),
  };
}

interface Activities {
  createActivities: () => object;
}

function appendSystemMessage(adapter: Activities) {
  const activities = adapter.createActivities() as Record<
    string,
    (threadId: string, id: string, content: string) => Promise<void>
  >;
  const append = Object.entries(activities).find(([name]) =>
    name.endsWith('AppendSystemMessage'),
  )?.[1];
  if (!append) throw new Error('appendSystemMessage activity not found');
  return append('thread-1', 'm-1', 'prompt');
}

function readonlyRedis() {
  return redisThatRejects(new Error(FAILOVER_READONLY));
}

describe('thread activities classify a Redis unavailable reply', () => {
  it.each([
    [
      'anthropic',
      () =>
        createAnthropicAdapter({
          redis: readonlyRedis() as never,
        }),
    ],
    ['openai', () => createOpenAiAdapter({ redis: readonlyRedis() as never })],
    [
      'google genai',
      () =>
        createGoogleGenAiAdapter({
          redis: readonlyRedis() as never,
        }),
    ],
  ])(
    '%s appendSystemMessage throws redis.unavailable and stays retryable',
    async (_name, create) => {
      try {
        await appendSystemMessage(create());
        expect.fail('append should throw');
      } catch (error) {
        expect(error).toBeInstanceOf(ApplicationFailure);
        const failure = error as ApplicationFailure;
        expect(failure.nonRetryable).toBe(false);
        expect(decodeFailure(error)).toMatchObject({
          tag: 'Application',
          failure: {
            tag: 'redis.unavailable',
            kind: 'operational',
            diagnostics: {
              message: FAILOVER_READONLY,
              providerCode: 'READONLY',
              source: 'redis',
            },
            retry: { hint: 'transient' },
          },
        });
      }
    },
  );

  it('reads a pipelined READONLY the same way', async () => {
    const reply = new Error(FAILOVER_READONLY);
    const aggregate = Object.assign(
      new Error(
        '1 commands failed, see .replies and .errorIndexes for more information',
      ),
      { replies: [reply], errorIndexes: [0] },
    );
    const adapter = createAnthropicAdapter({
      redis: redisThatRejects(aggregate) as never,
    });

    await expect(appendSystemMessage(adapter)).rejects.toMatchObject({
      type: 'redis.unavailable',
      message: FAILOVER_READONLY,
      nonRetryable: false,
    });
  });

  it.each([
    'LOADING Redis is loading the dataset',
    'BUSY Redis is busy running a script',
    'MASTERDOWN Link with MASTER is down',
    'CLUSTERDOWN Hash slot not served',
    'TRYAGAIN Multiple keys request',
  ])('classifies %s without stopping retries', async (reply) => {
    const adapter = createOpenAiAdapter({
      redis: redisThatRejects(new Error(reply)) as never,
    });

    await expect(appendSystemMessage(adapter)).rejects.toMatchObject({
      type: 'redis.unavailable',
      message: reply,
      nonRetryable: false,
    });
  });

  it('classifies the disconnect destroy sends to a command already waiting', async () => {
    const adapter = createAnthropicAdapter({
      redis: redisThatRejects(new Error('Disconnects client')) as never,
    });

    await expect(appendSystemMessage(adapter)).rejects.toMatchObject({
      type: 'redis.unavailable',
      message: 'Disconnects client',
      nonRetryable: false,
    });
  });

  it('passes a thread lease still held past its wait through as redis.lock_busy', async () => {
    const adapter = createAnthropicAdapter({
      redis: redisThatRejects(new RedisLockBusy('thread:lock:t-1')) as never,
    });

    await expect(appendSystemMessage(adapter)).rejects.toMatchObject({
      type: 'redis.lock_busy',
      nonRetryable: false,
    });
  });

  it('lets a command the server rejected outright stay a defect', async () => {
    const wrongType = new Error('WRONGTYPE Operation against a key');
    const adapter = createGoogleGenAiAdapter({
      redis: redisThatRejects(wrongType) as never,
    });

    await expect(appendSystemMessage(adapter)).rejects.toBe(wrongType);
  });
});
