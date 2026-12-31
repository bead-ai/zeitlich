import { createFakeRedis } from '../../lib/thread/test-utils.ts';
import { createAnthropicAdapter } from './anthropic/activities.ts';
import {
  createAnthropicThreadManager,
  type StoredMessage,
} from './anthropic/thread-manager.ts';
import { createGoogleGenAiAdapter } from './google-genai/activities.ts';
import { createLangChainAdapter } from './langchain/activities.ts';
import { createOpenAiAdapter } from './openai/activities.ts';

import { describe, expect, it, vi } from 'vitest';

const THREAD_OPS = [
  'InitializeThread',
  'AppendHumanMessage',
  'AppendSystemMessage',
  'AppendToolResult',
  'AppendAgentMessage',
  'ForkThread',
  'TruncateThread',
  'DiscardMessage',
  'LoadThreadState',
  'SaveThreadState',
  'HydrateThread',
  'FlushThread',
];

function message(id: string, text: string): StoredMessage {
  return {
    id,
    message: { role: 'user', content: [{ type: 'text', text }] },
  };
}

async function seed(
  redis: ReturnType<typeof createFakeRedis>,
  messages: StoredMessage[],
): Promise<void> {
  const thread = createAnthropicThreadManager({ redis, threadId: 'src' });
  await thread.initialize();
  await thread.append(messages);
}

describe('thread adapter activity names', () => {
  it.each([
    ['anthropic', () => createAnthropicAdapter({ redis: createFakeRedis() })],
    ['openai', () => createOpenAiAdapter({ redis: createFakeRedis() })],
    [
      'googleGenAI',
      () => createGoogleGenAiAdapter({ redis: createFakeRedis() }),
    ],
    ['langChain', () => createLangChainAdapter({ redis: createFakeRedis() })],
  ])('registers the %s ops under adapter and scope', (adapterId, create) => {
    expect(
      Object.keys(create().createActivities('codingAgent')).sort(),
    ).toEqual(THREAD_OPS.map((op) => `${adapterId}CodingAgent${op}`).sort());
    expect(Object.keys(create().createActivities()).sort()).toEqual(
      THREAD_OPS.map((op) => `${adapterId}${op}`).sort(),
    );
  });
});

describe('forkThread', () => {
  it('copies the thread and reports nothing without a prepare hook', async () => {
    const redis = createFakeRedis();
    await seed(redis, [message('m-1', 'one'), message('m-2', 'two')]);

    const { anthropicForkThread } = createAnthropicAdapter({
      redis,
    }).createActivities();

    expect(await anthropicForkThread('src', 'dst')).toBeUndefined();
    const forked = createAnthropicThreadManager({ redis, threadId: 'dst' });
    expect((await forked.load()).map((m) => m.id)).toEqual(['m-1', 'm-2']);
  });

  it('rewrites the fork with the prepare hook and reports the ids that survived', async () => {
    const redis = createFakeRedis();
    await seed(redis, [
      message('m-1', 'one'),
      message('m-2', 'two'),
      message('m-3', 'three'),
    ]);
    const onForkPrepareThread = vi.fn((messages: readonly StoredMessage[]) => [
      message('summary', '[summary]'),
      ...messages.slice(1),
    ]);

    const { anthropicForkThread } = createAnthropicAdapter({
      redis,
      hooks: { onForkPrepareThread },
    }).createActivities();

    expect(await anthropicForkThread('src', 'dst')).toEqual({
      messageIds: ['summary', 'm-2', 'm-3'],
    });
    expect(onForkPrepareThread).toHaveBeenCalledTimes(1);
    const source = createAnthropicThreadManager({ redis, threadId: 'src' });
    expect((await source.load()).map((m) => m.id)).toEqual([
      'm-1',
      'm-2',
      'm-3',
    ]);
  });

  it('maps each message of the fork with the transform hook, after the prepare hook', async () => {
    const redis = createFakeRedis();
    await seed(redis, [message('m1', 'one'), message('m2', 'two')]);
    const order: string[] = [];
    const { anthropicForkThread } = createAnthropicAdapter({
      redis,
      hooks: {
        onForkPrepareThread: (messages) => {
          order.push('prepare');
          return messages.slice(1);
        },
        onForkTransform: ({ id }, index) => {
          order.push('transform');
          return message(id, `mapped ${index}`);
        },
      },
    }).createActivities();

    await anthropicForkThread('src', 'dst');

    expect(order).toEqual(['prepare', 'transform']);
    const fork = createAnthropicThreadManager({ redis, threadId: 'dst' });
    expect(await fork.load()).toEqual([message('m2', 'mapped 0')]);
  });

  it('leaves the rewritten fork open to a replayed append of a dropped id', async () => {
    const redis = createFakeRedis();
    await seed(redis, [message('m-1', 'one'), message('m-2', 'two')]);

    const { anthropicForkThread } = createAnthropicAdapter({
      redis,
      hooks: { onForkPrepareThread: (messages) => messages.slice(1) },
    }).createActivities();
    await anthropicForkThread('src', 'dst');

    const forked = createAnthropicThreadManager({ redis, threadId: 'dst' });
    await forked.append([message('m-1', 'again')]);
    expect((await forked.load()).map((m) => m.id)).toEqual(['m-2', 'm-1']);
  });
});
