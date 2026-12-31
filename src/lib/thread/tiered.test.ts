import { ADAPTER_ID as ANTHROPIC } from '../../adapters/thread/anthropic/adapter-id.ts';
import { ADAPTER_ID as GOOGLE_GENAI } from '../../adapters/thread/google-genai/adapter-id.ts';
import {
  ANTHROPIC_ADAPTER_ID,
  GOOGLE_GENAI_ADAPTER_ID,
  LANGCHAIN_ADAPTER_ID,
  OPENAI_ADAPTER_ID,
  type ThreadAdapterId,
} from '../../adapters/thread/index.ts';
import { ADAPTER_ID as LANGCHAIN } from '../../adapters/thread/langchain/adapter-id.ts';
import { ADAPTER_ID as OPENAI } from '../../adapters/thread/openai/adapter-id.ts';
import type { PersistedThreadState } from '../state/types.ts';
import {
  getThreadListKey,
  getThreadMessageDedupKey,
  getThreadMetaKey,
  getThreadStateKey,
} from './keys.ts';
import { createThreadManager } from './manager.ts';
import { resolveThreadAdapter } from './resolve-adapter.ts';
import { applySnapshot, encodeSnapshot } from './snapshot.ts';
import { createFakeRedis, createMemoryColdStore } from './test-utils.ts';
import { createTieredThreadManager } from './tiered.ts';
import type { ThreadRedis } from './types.ts';

import { beforeEach, describe, expect, expectTypeOf, it } from 'vitest';

interface TestMsg {
  id: string;
  text: string;
}

const sampleState: PersistedThreadState = {
  tasks: [
    [
      't1',
      {
        id: 't1',
        subject: 'do thing',
        description: 'do it',
        activeForm: 'doing',
        status: 'pending',
        metadata: {},
        blockedBy: [],
        blocks: [],
      },
    ],
  ],
  custom: { counter: 7 },
};

function makeTiered(
  redis: ThreadRedis,
  threadId: string,
  coldStore?: ReturnType<typeof createMemoryColdStore>,
  ttlSeconds?: number,
) {
  return createTieredThreadManager<TestMsg>({
    redis,
    threadId,
    idOf: (m) => m.id,
    ...(coldStore && { coldStore }),
    ...(ttlSeconds !== undefined && { ttlSeconds }),
  });
}

describe('createTieredThreadManager — no cold store', () => {
  it('hydrate is a no-op when no cold store is wired', async () => {
    const redis = createFakeRedis();
    const tm = makeTiered(redis, 't-1');
    await tm.hydrate();
    expect(await redis.exists(getThreadMetaKey('messages', 't-1'))).toBe(0);
  });

  it('flush is a no-op when no cold store is wired', async () => {
    const redis = createFakeRedis();
    const tm = makeTiered(redis, 't-1');
    await tm.initialize();
    await tm.append([{ id: 'm1', text: 'hello' }]);
    await tm.flush();
    expect(await tm.load()).toEqual([{ id: 'm1', text: 'hello' }]);
  });

  it('delegates all BaseThreadManager ops to the underlying Redis manager', async () => {
    const redis = createFakeRedis();
    const tm = makeTiered(redis, 't-1');
    await tm.initialize();
    await tm.append([
      { id: 'm1', text: 'a' },
      { id: 'm2', text: 'b' },
    ]);
    await tm.saveState(sampleState);

    expect(await tm.length()).toBe(2);
    expect(await tm.loadState()).toEqual(sampleState);
    expect(await tm.load()).toEqual([
      { id: 'm1', text: 'a' },
      { id: 'm2', text: 'b' },
    ]);

    await tm.truncateFromId('m2');
    expect(await tm.load()).toEqual([{ id: 'm1', text: 'a' }]);
  });
});

describe('createTieredThreadManager — with cold store', () => {
  let redis: ThreadRedis;
  let cold: ReturnType<typeof createMemoryColdStore>;

  beforeEach(() => {
    redis = createFakeRedis();
    cold = createMemoryColdStore();
  });

  it('flush writes messages + state + dedupIds to the cold store', async () => {
    const tm = makeTiered(redis, 't-1', cold);
    await tm.initialize();
    await tm.append([{ id: 'm1', text: 'hello' }]);
    await tm.append([{ id: 'm2', text: 'world' }]);
    await tm.saveState(sampleState);

    await tm.flush({ deleteHot: false });

    const snap = cold._snapshots.get('messages::t-1');
    expect(snap).toBeDefined();
    if (!snap) throw new Error('expected snapshot');
    expect(snap.v).toBe(1);
    expect(snap.messages.map((raw) => JSON.parse(raw) as TestMsg)).toEqual([
      { id: 'm1', text: 'hello' },
      { id: 'm2', text: 'world' },
    ]);
    expect(snap.state).toEqual(sampleState);
    expect(snap.dedupIds).toEqual(['m1', 'm2']);
  });

  it('flush is a no-op when the thread is cold (no hot tier present)', async () => {
    const tm = makeTiered(redis, 't-1', cold);
    await tm.flush();
    expect(cold._calls.write).toBe(0);
    expect(cold._snapshots.size).toBe(0);
  });

  it('defaults to deleting the hot tier after a successful flush', async () => {
    const tm = makeTiered(redis, 't-1', cold);
    await tm.initialize();
    await tm.append([{ id: 'm1', text: 'hello' }]);
    await tm.saveState(sampleState);

    await tm.flush();

    expect(await redis.exists(getThreadListKey('messages', 't-1'))).toBe(0);
    expect(await redis.exists(getThreadMetaKey('messages', 't-1'))).toBe(0);
    expect(await redis.exists(getThreadStateKey('messages', 't-1'))).toBe(0);
    expect(await redis.exists(getThreadMessageDedupKey('t-1', 'm1'))).toBe(0);
  });

  it('flush({ deleteHot: false }) leaves the hot tier intact', async () => {
    const tm = makeTiered(redis, 't-1', cold);
    await tm.initialize();
    await tm.append([{ id: 'm1', text: 'hello' }]);

    await tm.flush({ deleteHot: false });

    expect(await tm.load()).toEqual([{ id: 'm1', text: 'hello' }]);
  });

  it('hydrate restores messages + state + dedup markers from the cold store', async () => {
    // Seed the cold store via a separate manager instance.
    const seed = makeTiered(redis, 't-1', cold);
    await seed.initialize();
    await seed.append([
      { id: 'm1', text: 'a' },
      { id: 'm2', text: 'b' },
    ]);
    await seed.saveState(sampleState);
    await seed.flush(); // archives + drops hot tier

    expect(await redis.exists(getThreadMetaKey('messages', 't-1'))).toBe(0);

    // Restore into a fresh manager on the same Redis.
    const restored = makeTiered(redis, 't-1', cold);
    await restored.hydrate();

    expect(await restored.load()).toEqual([
      { id: 'm1', text: 'a' },
      { id: 'm2', text: 'b' },
    ]);
    expect(await restored.loadState()).toEqual(sampleState);

    // Re-append m1 — should be skipped because dedup keys were re-primed.
    await restored.append([{ id: 'm1', text: 'a' }]);
    expect(await restored.length()).toBe(2);
  });

  it('hydrate is idempotent — no-op when the thread is already hot', async () => {
    const tm = makeTiered(redis, 't-1', cold);
    await tm.initialize();
    await tm.append([{ id: 'existing', text: 'in redis' }]);

    // Pre-seed the cold store with different content.
    await cold.write('messages', 't-1', {
      v: 1,
      messages: [JSON.stringify({ id: 'from-cold', text: 'different' })],
      state: sampleState,
      dedupIds: ['from-cold'],
    });

    await tm.hydrate();

    expect(await tm.load()).toEqual([{ id: 'existing', text: 'in redis' }]);
    // Hot thread: the cold store is never read.
    expect(cold._calls.read).toBe(0);
  });

  it('hydrate is a no-op when nothing is archived in the cold store', async () => {
    const tm = makeTiered(redis, 't-1', cold);
    await tm.hydrate();
    expect(await redis.exists(getThreadMetaKey('messages', 't-1'))).toBe(0);
    expect(cold._calls.read).toBe(1);
  });

  it('flush → hydrate is a full round-trip for an empty thread', async () => {
    const tm = makeTiered(redis, 't-1', cold);
    await tm.initialize();
    await tm.flush();

    const restored = makeTiered(redis, 't-1', cold);
    await restored.hydrate();
    expect(await restored.load()).toEqual([]);
    expect(await restored.length()).toBe(0);
  });

  it('repeated flushes converge (idempotent cold writes)', async () => {
    const tm = makeTiered(redis, 't-1', cold);
    await tm.initialize();
    await tm.append([{ id: 'm1', text: 'hello' }]);
    await tm.flush({ deleteHot: false });
    await tm.flush({ deleteHot: false });
    expect(cold._calls.write).toBe(2);
    const snap = cold._snapshots.get('messages::t-1');
    if (!snap) throw new Error('expected snapshot');
    expect(snap.messages).toHaveLength(1);
  });

  it('repeated hydrates converge (only the first one writes Redis)', async () => {
    await cold.write('messages', 't-1', {
      v: 1,
      messages: [JSON.stringify({ id: 'm1', text: 'hello' })],
      state: null,
      dedupIds: ['m1'],
    });
    const tm = makeTiered(redis, 't-1', cold);
    await tm.hydrate();
    await tm.hydrate();
    expect(await tm.load()).toEqual([{ id: 'm1', text: 'hello' }]);
  });

  it('fork from a hydrated source preserves messages in the new thread', async () => {
    // Archive a source thread into cold storage and drop its hot tier.
    const seed = makeTiered(redis, 'src', cold);
    await seed.initialize();
    await seed.append([{ id: 'm1', text: 'a' }]);
    await seed.append([{ id: 'm2', text: 'b' }]);
    await seed.flush();

    // Hydrate source (mirrors what session.ts does for mode:"fork")
    // then fork into a new thread on the same Redis.
    const src = makeTiered(redis, 'src', cold);
    await src.hydrate();
    await src.fork('forked');

    const target = createThreadManager<TestMsg>({
      redis,
      threadId: 'forked',
      idOf: (m) => m.id,
    });
    expect(await target.load()).toEqual([
      { id: 'm1', text: 'a' },
      { id: 'm2', text: 'b' },
    ]);
  });

  it('honors a custom ttlSeconds when restoring', async () => {
    await cold.write('messages', 't-1', {
      v: 1,
      messages: [JSON.stringify({ id: 'm1', text: 'hi' })],
      state: null,
      dedupIds: ['m1'],
    });
    const tm = makeTiered(redis, 't-1', cold, 60);
    await tm.hydrate();
    const ttls = (redis as unknown as { _ttls: Map<string, number> })._ttls;
    expect(ttls.get(getThreadMetaKey('messages', 't-1'))).toBe(60);
    expect(ttls.get(getThreadListKey('messages', 't-1'))).toBe(60);
    expect(ttls.get(getThreadMessageDedupKey('t-1', 'm1'))).toBe(60);
  });
});

describe('thread adapter identity', () => {
  it('matches wire-format strings and narrows to the ThreadAdapterId literal union', () => {
    expect([
      [LANGCHAIN, LANGCHAIN_ADAPTER_ID],
      [GOOGLE_GENAI, GOOGLE_GENAI_ADAPTER_ID],
      [ANTHROPIC, ANTHROPIC_ADAPTER_ID],
      [OPENAI, OPENAI_ADAPTER_ID],
    ]).toEqual([
      ['langChain', 'langChain'],
      ['googleGenAI', 'googleGenAI'],
      ['anthropic', 'anthropic'],
      ['openai', 'openai'],
    ]);

    expectTypeOf(LANGCHAIN).toEqualTypeOf<'langChain'>();
    expectTypeOf(GOOGLE_GENAI).toEqualTypeOf<'googleGenAI'>();
    expectTypeOf(ANTHROPIC).toEqualTypeOf<'anthropic'>();
    expectTypeOf(OPENAI).toEqualTypeOf<'openai'>();

    const allow = (_id: ThreadAdapterId): void => undefined;
    allow(LANGCHAIN);
    allow(GOOGLE_GENAI);
    allow(ANTHROPIC);
    allow(OPENAI);
    // @ts-expect-error — arbitrary strings aren't members of the union
    allow('someOtherAdapter');
  });
});

describe('resolveThreadAdapter', () => {
  const ThreadKey = 'org:o-1:messages';
  let redis: ThreadRedis & { _store: Map<string, unknown> };

  beforeEach(() => {
    redis = createFakeRedis();
  });

  it('records the configured adapter id on initialize', async () => {
    const tm = createThreadManager<TestMsg>({
      redis,
      threadId: 't-1',
      key: ThreadKey,
      idOf: (m) => m.id,
      adapter: 'anthropic',
    });
    await tm.initialize();

    expect(await redis.get(getThreadMetaKey(ThreadKey, 't-1'))).toBe(
      'anthropic',
    );
    expect(
      await resolveThreadAdapter({
        redis,
        threadKey: ThreadKey,
        threadId: 't-1',
      }),
    ).toBe('anthropic');
  });

  it('falls back to the legacy marker when no adapter is configured', async () => {
    const tm = createThreadManager<TestMsg>({
      redis,
      threadId: 't-1',
      key: ThreadKey,
      idOf: (m) => m.id,
    });
    await tm.initialize();

    expect(await redis.get(getThreadMetaKey(ThreadKey, 't-1'))).toBe('1');
    expect(
      await resolveThreadAdapter({
        redis,
        threadKey: ThreadKey,
        threadId: 't-1',
      }),
    ).toBeNull();
  });

  it('carries the adapter over to a forked thread', async () => {
    const tm = createThreadManager<TestMsg>({
      redis,
      threadId: 't-1',
      key: ThreadKey,
      idOf: (m) => m.id,
      adapter: 'langChain',
    });
    await tm.initialize();
    await tm.append([{ id: 'm1', text: 'hello' }]);
    await tm.fork('t-2');

    expect(
      await resolveThreadAdapter({
        redis,
        threadKey: ThreadKey,
        threadId: 't-2',
      }),
    ).toBe('langChain');
  });

  it('returns null for a thread that was never initialized', async () => {
    expect(
      await resolveThreadAdapter({
        redis,
        threadKey: ThreadKey,
        threadId: 'missing',
      }),
    ).toBeNull();
  });

  it('survives a flush that drops the hot tier', async () => {
    const coldStore = createMemoryColdStore();
    const tm = createTieredThreadManager<TestMsg>({
      redis,
      threadId: 't-1',
      key: ThreadKey,
      idOf: (m) => m.id,
      adapter: 'anthropic',
      coldStore,
    });
    await tm.initialize();
    await tm.append([{ id: 'm1', text: 'hello' }]);
    await tm.flush();

    expect(await redis.get(getThreadMetaKey(ThreadKey, 't-1'))).toBeNull();
    expect(
      await resolveThreadAdapter({
        redis,
        threadKey: ThreadKey,
        threadId: 't-1',
        coldStore,
      }),
    ).toBe('anthropic');
  });

  it('restores the marker into the hot tier on hydrate', async () => {
    const coldStore = createMemoryColdStore();
    const config = {
      redis,
      threadId: 't-1',
      key: ThreadKey,
      idOf: (m: TestMsg) => m.id,
      adapter: 'anthropic',
      coldStore,
    };
    const tm = createTieredThreadManager<TestMsg>(config);
    await tm.initialize();
    await tm.append([{ id: 'm1', text: 'hello' }]);
    await tm.flush();

    await createTieredThreadManager<TestMsg>(config).hydrate();

    expect(await redis.get(getThreadMetaKey(ThreadKey, 't-1'))).toBe(
      'anthropic',
    );
  });

  it('omits the adapter from snapshots of legacy threads', async () => {
    const tm = createThreadManager<TestMsg>({
      redis,
      threadId: 't-1',
      key: ThreadKey,
      idOf: (m) => m.id,
    });
    await tm.initialize();

    const snapshot = await encodeSnapshot({
      redis,
      threadKey: ThreadKey,
      threadId: 't-1',
    });

    expect(snapshot?.adapter).toBeUndefined();

    if (!snapshot) throw new Error('expected snapshot');
    await redis.del(getThreadMetaKey(ThreadKey, 't-1'));
    await applySnapshot({
      redis,
      threadKey: ThreadKey,
      threadId: 't-1',
      snapshot,
    });

    expect(await redis.get(getThreadMetaKey(ThreadKey, 't-1'))).toBe('1');
    expect(
      await resolveThreadAdapter({
        redis,
        threadKey: ThreadKey,
        threadId: 't-1',
      }),
    ).toBeNull();
  });

  it('ignores the cold tier when the hot marker already names an adapter', async () => {
    const coldStore = createMemoryColdStore();
    const tm = createThreadManager<TestMsg>({
      redis,
      threadId: 't-1',
      key: ThreadKey,
      idOf: (m) => m.id,
      adapter: 'langChain',
    });
    await tm.initialize();

    expect(
      await resolveThreadAdapter({
        redis,
        threadKey: ThreadKey,
        threadId: 't-1',
        coldStore,
      }),
    ).toBe('langChain');
    expect(coldStore._calls.read).toBe(0);
  });
});
