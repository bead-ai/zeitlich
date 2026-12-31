import type { PersistedThreadState } from '../state/types.ts';
import {
  getThreadListKey,
  getThreadLockKey,
  getThreadMessageDedupKey,
  getThreadMetaKey,
  THREAD_TTL_SECONDS,
} from './keys.ts';
import { withLock, withThreadLock } from './lock.ts';
import { createThreadManager } from './manager.ts';
import {
  createMemoryColdStore,
  createFakeRedis as createThreadRedis,
} from './test-utils.ts';
import { createTieredThreadManager } from './tiered.ts';
import type { ThreadRedis } from './types.ts';

import type { RedisClientType } from 'redis';
import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';

type Keys = string | string[];
const toKeys = (keys: Keys): string[] => (Array.isArray(keys) ? keys : [keys]);

/**
 * Minimal in-memory node-redis stub exposing just the commands used by
 * `createThreadManager`'s state methods (get/set/del/exists/expire) plus
 * the list helpers needed for `initialize`/`fork`. Uses the node-redis
 * (`redis`) camelCase API and array-or-variadic keys.
 */
function createFakeRedis(): ThreadRedis {
  const store = new Map<string, string>();

  const redis = {
    async get(key: string): Promise<string | null> {
      return store.has(key) ? (store.get(key) as string) : null;
    },
    async set(
      key: string,
      value: string,
      _options?: { EX?: number },
    ): Promise<'OK'> {
      store.set(key, String(value));
      return 'OK';
    },
    async del(keys: Keys): Promise<number> {
      let removed = 0;
      for (const k of toKeys(keys)) {
        if (store.delete(k)) removed++;
      }
      return removed;
    },
    async exists(keys: Keys): Promise<number> {
      return toKeys(keys).reduce((acc, k) => acc + (store.has(k) ? 1 : 0), 0);
    },
    async expire(_key: string, _ttl: number): Promise<number> {
      return 1;
    },
    async lRange(): Promise<string[]> {
      return [];
    },
    async rPush(): Promise<number> {
      return 0;
    },
    _store: store,
  } as unknown as ThreadRedis & { _store: Map<string, string> };

  return redis;
}

const baseSlice: PersistedThreadState = {
  tasks: [
    [
      't1',
      {
        id: 't1',
        subject: 'do a thing',
        description: 'do it',
        activeForm: 'doing a thing',
        status: 'pending',
        metadata: {},
        blockedBy: [],
        blocks: [],
      },
    ],
  ],
  custom: { counter: 7, label: 'hello' },
};

describe('createThreadManager state persistence', () => {
  let redis: ThreadRedis & { _store: Map<string, string> };

  beforeEach(() => {
    redis = createFakeRedis() as ThreadRedis & {
      _store: Map<string, string>;
    };
  });

  async function initThread(threadId: string): Promise<void> {
    const tm = createThreadManager({ redis, threadId });
    await tm.initialize();
  }

  it('loadState returns null when nothing has been saved', async () => {
    await initThread('thread-1');
    const tm = createThreadManager({ redis, threadId: 'thread-1' });
    expect(await tm.loadState()).toBeNull();
  });

  it('saveState writes a round-trippable JSON slice', async () => {
    await initThread('thread-1');
    const tm = createThreadManager({ redis, threadId: 'thread-1' });
    await tm.saveState(baseSlice);

    const loaded = await tm.loadState();
    expect(loaded).toEqual(baseSlice);
  });

  it('saveStateChanges applies changes to the stored slice, and writes nothing when one is refused', async () => {
    await initThread('thread-1');
    const tm = createThreadManager({ redis, threadId: 'thread-1' });
    await tm.saveState({ ...baseSlice, custom: { rows: [1, 2], label: 'a' } });

    expect(
      await tm.saveStateChanges({
        changes: 1,
        custom: {
          rows: { array: { base: 'stale', length: 3, set: [[2, 3]] } },
        },
      }),
    ).toEqual({ conflicts: ['rows'] });
    expect((await tm.loadState())?.custom).toEqual({
      rows: [1, 2],
      label: 'a',
    });

    expect(
      await tm.saveStateChanges({
        changes: 1,
        custom: { rows: { value: [1, 2, 3] } },
      }),
    ).toEqual({});
    expect(await tm.loadState()).toEqual({
      ...baseSlice,
      custom: { rows: [1, 2, 3], label: 'a' },
    });
  });

  it("saveState keeps a ledger entry another execution added since this one's load", async () => {
    await initThread('thread-1');
    const tm = createThreadManager({ redis, threadId: 'thread-1' });
    const writerOf = (workflowId: string, startedAt: string) => ({
      execution: { workflowId, runId: `${workflowId}-run` },
      workflowType: 'Agent',
      agentName: 'agent',
      mode: 'new' as const,
      startedAt,
      sessions: 1,
    });
    const parent = writerOf('parent', '2026-01-01T00:00:00.000Z');
    const child = writerOf('child', '2026-01-01T00:01:00.000Z');
    // The child, continuing the thread, saved both while the parent waited.
    await tm.saveState({
      ...baseSlice,
      lineage: { v: 1, writers: [parent, child], dropped: 0 },
    });
    // The parent saves the ledger it loaded at its start, now patched.
    await tm.saveState({
      ...baseSlice,
      lineage: {
        v: 1,
        writers: [{ ...parent, exitReason: 'completed' }],
        dropped: 0,
      },
    });
    const loaded = await tm.loadState();
    expect(loaded?.lineage?.writers.map((w) => w.execution.workflowId)).toEqual(
      ['parent', 'child'],
    );
    expect(loaded?.lineage?.writers[0]?.exitReason).toBe('completed');
    // The rest of the slice is the last save's.
    expect(loaded?.custom).toEqual(baseSlice.custom);
  });

  it("saveState keeps another writer's request prefix with its ledger entry", async () => {
    await initThread('thread-1');
    const tm = createThreadManager({ redis, threadId: 'thread-1' });
    const writerOf = (workflowId: string, requestPrefix: string) => ({
      execution: { workflowId, runId: `${workflowId}-run` },
      workflowType: 'Agent',
      agentName: workflowId,
      mode: 'new' as const,
      startedAt: `2026-01-01T00:0${workflowId === 'parent' ? 0 : 1}:00.000Z`,
      sessions: 1,
      requestPrefix,
    });
    const parentPrefix = { systemPrompt: 'parent', tools: [] };
    const childPrefix = { systemPrompt: 'child', tools: [] };
    await tm.saveState({
      ...baseSlice,
      lineage: {
        v: 1,
        writers: [writerOf('parent', 'p'), writerOf('child', 'c')],
        dropped: 0,
      },
      requestPrefixes: { p: parentPrefix, c: childPrefix },
    });
    await tm.saveState({
      ...baseSlice,
      lineage: { v: 1, writers: [writerOf('parent', 'p2')], dropped: 0 },
      requestPrefixes: { p: parentPrefix, p2: { ...parentPrefix, tools: [] } },
    });

    // The parent's earlier prefix is named by no writer any more.
    expect((await tm.loadState())?.requestPrefixes).toEqual({
      p2: parentPrefix,
      c: childPrefix,
    });
  });

  it("saveState keeps the sidecar checks another writer's turns asked for", async () => {
    await initThread('thread-1');
    const tm = createThreadManager({ redis, threadId: 'thread-1' });
    const writerOf = (workflowId: string) => ({
      execution: { workflowId, runId: `${workflowId}-run` },
      workflowType: 'Agent',
      agentName: workflowId,
      mode: 'new' as const,
      startedAt: '2026-01-01T00:00:00.000Z',
      sessions: 1,
    });
    // The child, continuing the thread, saved its turn's check.
    await tm.saveState({
      ...baseSlice,
      lineage: {
        v: 1,
        writers: [writerOf('parent'), writerOf('child')],
        dropped: 0,
      },
      sidecar: {
        v: 1,
        entries: [],
        dropped: 0,
        contexts: {
          texts: ['Child check'],
          turns: [{ messageId: 'c1', texts: [0] }],
        },
      },
    });
    // The parent saves the record it held, with its own later turn.
    await tm.saveState({
      ...baseSlice,
      lineage: { v: 1, writers: [writerOf('parent')], dropped: 0 },
      sidecar: {
        v: 1,
        entries: [],
        dropped: 0,
        contexts: {
          texts: ['Parent check'],
          turns: [{ messageId: 'p2', texts: [0] }],
        },
      },
    });

    expect((await tm.loadState())?.sidecar?.contexts).toEqual({
      texts: ['Child check', 'Parent check'],
      turns: [
        { messageId: 'c1', texts: [0] },
        { messageId: 'p2', texts: [1] },
      ],
    });
  });

  it("saveState replaces a fork's copied ledger, then merges the fork's own", async () => {
    await initThread('source');
    const src = createThreadManager({ redis, threadId: 'source' });
    const parent = {
      execution: { workflowId: 'parent', runId: 'parent-run' },
      workflowType: 'Agent',
      agentName: 'agent',
      mode: 'new' as const,
      startedAt: '2026-01-01T00:00:00.000Z',
      sessions: 1,
    };
    await src.saveState({
      ...baseSlice,
      lineage: { v: 1, writers: [parent], dropped: 0 },
    });
    const fork = await src.fork('fork');
    const forkWriter = {
      ...parent,
      execution: { workflowId: 'child', runId: 'child-run' },
      mode: 'fork' as const,
      startedAt: '2026-01-01T00:01:00.000Z',
    };
    const source = {
      threadKey: 'messages',
      threadId: 'source',
      forkedAt: '2026-01-01T00:01:00.000Z',
      byExecution: forkWriter.execution,
    };
    await fork.saveState({
      ...baseSlice,
      lineage: { v: 1, source, writers: [forkWriter], dropped: 0 },
    });
    expect(
      (await fork.loadState())?.lineage?.writers.map(
        (w) => w.execution.workflowId,
      ),
    ).toEqual(['child']);
    // A later save on the fork merges, as on any thread.
    const grandchild = {
      ...forkWriter,
      execution: { workflowId: 'grandchild', runId: 'grandchild-run' },
      mode: 'continue' as const,
      startedAt: '2026-01-01T00:02:00.000Z',
    };
    await fork.saveState({
      ...baseSlice,
      lineage: { v: 1, source, writers: [forkWriter, grandchild], dropped: 0 },
    });
    await fork.saveState({
      ...baseSlice,
      lineage: {
        v: 1,
        source,
        writers: [{ ...forkWriter, exitReason: 'completed' }],
        dropped: 0,
      },
    });
    expect(
      (await fork.loadState())?.lineage?.writers.map(
        (w) => w.execution.workflowId,
      ),
    ).toEqual(['child', 'grandchild']);
  });

  it('saveState throws if the thread was never initialized', async () => {
    const tm = createThreadManager({ redis, threadId: 'missing' });
    await expect(tm.saveState(baseSlice)).rejects.toThrow(/does not exist/);
  });

  it('fork copies the persisted state slice to the new thread', async () => {
    await initThread('source');
    const src = createThreadManager({ redis, threadId: 'source' });
    await src.saveState(baseSlice);

    const dst = await src.fork('target');

    expect(await dst.loadState()).toEqual(baseSlice);
  });

  it("fork leaves the new thread's slice null when source has none", async () => {
    await initThread('source');
    const src = createThreadManager({ redis, threadId: 'source' });

    const dst = await src.fork('target');

    expect(await dst.loadState()).toBeNull();
  });

  it('fork refuses its own thread as the destination', async () => {
    await initThread('source');
    const src = createThreadManager({ redis, threadId: 'source' });

    await expect(src.fork('source')).rejects.toThrow(/onto itself/);
  });

  it('deleteState removes only the state key', async () => {
    await initThread('thread-1');
    const tm = createThreadManager({ redis, threadId: 'thread-1' });
    await tm.saveState(baseSlice);

    await tm.deleteState();

    expect(await tm.loadState()).toBeNull();
    const keys = Array.from(redis._store.keys());
    expect(keys.some((k) => k.includes(':meta:'))).toBe(true);
    expect(keys.some((k) => k.includes(':state'))).toBe(false);
  });

  it('delete removes messages + meta + state together', async () => {
    await initThread('thread-1');
    const tm = createThreadManager({ redis, threadId: 'thread-1' });
    await tm.saveState(baseSlice);

    await tm.delete();

    expect(redis._store.size).toBe(0);
  });
});

describe('thread message idempotency', () => {
  const m1 = { id: 'm1', text: 'first' };
  const m2 = { id: 'm2', text: 'second' };
  const m3 = { id: 'm3', text: 'third' };
  const make = () =>
    createThreadManager({
      redis: createThreadRedis(),
      threadId: 'retry-thread',
      idOf: (m: typeof m1) => m.id,
    });

  it('keeps one message when an append activity is retried concurrently', async () => {
    const thread = make();
    await thread.initialize();
    await Promise.all([
      thread.append([m1]),
      thread.append([m1]),
      thread.append([m1]),
    ]);
    expect(await thread.load()).toEqual([m1]);
  });

  it('deduplicates individual ids across overlapping batches and duplicate ids within a batch', async () => {
    const thread = make();
    await thread.initialize();
    await thread.append([m1, m2, m1]);
    await thread.append([m2, m3]);
    await thread.append([m1]);
    expect(await thread.load()).toEqual([m1, m2, m3]);
  });

  it('distinguishes a colon-containing message id from a batch with the same legacy key', async () => {
    const thread = make();
    await thread.initialize();
    const combined = { id: 'm1:m2', text: 'distinct message' };
    await thread.append([m1, m2]);
    await thread.append([combined]);
    await thread.append([combined]);
    await thread.append([m1, m2]);
    expect(await thread.load()).toEqual([m1, m2, combined]);
  });

  it('archives the message markers along with the hot thread', async () => {
    const redis = createThreadRedis();
    const thread = createTieredThreadManager({
      redis,
      threadId: 'archive',
      idOf: (m: typeof m1) => m.id,
      coldStore: createMemoryColdStore(),
    });
    await thread.initialize();
    await thread.append([m1, m2]);
    await thread.flush();
    expect([...redis._store.keys()]).toEqual([]);
    await thread.hydrate();
    await thread.append([m1, m2]);
    expect(await thread.load()).toEqual([m1, m2]);
  });

  it('writes only individual markers in the deployed namespace', async () => {
    const redis = createThreadRedis();
    const thread = createThreadManager({
      redis,
      threadId: 'modern',
      idOf: (m: typeof m1) => m.id,
    });
    await thread.initialize();
    await thread.append([m1, m2]);
    expect(
      [...redis._store.keys()].filter((key) => key.startsWith('dedup')),
    ).toEqual([
      getThreadMessageDedupKey('modern', m1.id),
      getThreadMessageDedupKey('modern', m2.id),
    ]);
    await thread.append([m1, m2]);
    expect(await thread.load()).toEqual([m1, m2]);
  });

  it('can reappend a truncated batch under the same ids on a rewind', async () => {
    const thread = make();
    await thread.initialize();
    await thread.append([m1, m2, m3]);
    await thread.truncateFromId('m2');
    const revised = { ...m2, text: 'retried' };
    await thread.append([revised, m3]);
    await thread.append([revised, m3]);
    expect(await thread.load()).toEqual([m1, revised, m3]);
  });

  it('discards a message and refuses a batch it leads from then on', async () => {
    const thread = make();
    await thread.initialize();
    await thread.append([m1]);

    // Discarded before its writer got there: the late write is refused whole.
    await thread.discardFromId('m2');
    await thread.append([m2, { id: 'm2:1', text: 'rest of the turn' }]);
    expect(await thread.load()).toEqual([m1]);

    // Discarded after it landed: it goes, with everything after it.
    await thread.append([m3]);
    await thread.discardFromId('m3');
    await thread.append([m3]);
    expect(await thread.load()).toEqual([m1]);

    // Other ids are unaffected.
    await thread.append([{ id: 'm4', text: 'fourth' }]);
    expect((await thread.load()).map((m) => m.id)).toEqual(['m1', 'm4']);
  });

  it('uses atomic append without loading the conversation until an overwrite finds an existing id', async () => {
    const redis = createThreadRedis();
    const thread = createThreadManager({
      redis,
      threadId: 'fast-save',
      idOf: (m: typeof m1) => m.id,
    });
    await thread.initialize();
    const read = vi.spyOn(redis, 'lRange');
    const evalScript = vi.spyOn(redis, 'eval');
    await thread.append([m1], { overwrite: true });
    expect(read).not.toHaveBeenCalled();
    expect(evalScript).toHaveBeenCalledTimes(1);
    const revised = { ...m1, text: 'successful retry' };
    await thread.append([revised], { overwrite: true });
    expect(read).toHaveBeenCalledTimes(1);
    expect(await thread.load()).toEqual([revised]);
  });

  it('replaces hook-modified content in place without duplicating later messages', async () => {
    const thread = make();
    await thread.initialize();
    await thread.append([m1, m2, m3]);
    const revised = { ...m2, text: 'hook replacement' };
    await thread.append([revised], { overwrite: true });
    await thread.append([revised], { overwrite: true });
    await thread.append([m2]);
    expect(await thread.load()).toEqual([m1, revised, m3]);
  });

  it('can reuse message ids when a thread is reinitialized or deleted', async () => {
    const thread = make();
    await thread.initialize();
    await thread.append([m1]);
    await thread.initialize();
    await thread.append([m1]);
    expect(await thread.load()).toEqual([m1]);
    await thread.delete();
    await thread.initialize();
    await thread.append([m1]);
    expect(await thread.load()).toEqual([m1]);
  });

  it('deduplicates batches after a cold-store round trip', async () => {
    const thread = createTieredThreadManager({
      redis: createThreadRedis(),
      threadId: 'cold-retry',
      idOf: (m: typeof m1) => m.id,
      coldStore: createMemoryColdStore(),
    });
    await thread.initialize();
    await thread.append([m1, m2]);
    await thread.flush();
    await thread.hydrate();
    await thread.append([m1, m2]);
    await thread.append([m2, m3]);
    expect(await thread.load()).toEqual([m1, m2, m3]);
  });

  it('deduplicates messages copied by fork and replaceAll', async () => {
    const thread = make();
    await thread.initialize();
    await thread.append([m1, m2]);
    const fork = await thread.fork('fork-retry');
    await fork.append([m1, m2]);
    expect(await fork.load()).toEqual([m1, m2]);
    await thread.replaceAll([m2]);
    await thread.append([m2, m3]);
    expect(await thread.load()).toEqual([m2, m3]);
  });
});

describe('ThreadRedis contract', () => {
  // Type-level contract enforced by tsc --noEmit so node-redis signature changes fail here.
  it('accepts a node-redis client wherever the thread layer wants a ThreadRedis', () => {
    expectTypeOf<RedisClientType>().toExtend<ThreadRedis>();
  });
});

describe('thread keys (public helpers)', () => {
  it('formats list and meta keys consistently', () => {
    expect(getThreadListKey('messages', 'abc')).toBe('messages:thread:abc');
    expect(getThreadListKey('myScope', 'xyz')).toBe('myScope:thread:xyz');
    expect(getThreadMetaKey('messages', 'abc')).toBe(
      'messages:meta:thread:abc',
    );
    expect(getThreadMetaKey('myScope', 'xyz')).toBe('myScope:meta:thread:xyz');
  });

  it('writes and reads via the exact keys returned by the public helpers', async () => {
    const store = new Map<string, string[]>();
    const meta = new Map<string, string>();

    const writtenListExpires = new Map<string, number>();
    const writtenMetaExpires = new Map<string, number>();

    const redis = {
      get: vi.fn(async (k: string) => meta.get(k) ?? null),
      exists: vi.fn(async (k: string) => (meta.has(k) ? 1 : 0)),
      set: vi.fn(async (k: string, v: string, options?: { EX?: number }) => {
        meta.set(k, v);
        if (options?.EX !== undefined) writtenMetaExpires.set(k, options.EX);
        return 'OK';
      }),
      del: vi.fn(async (keys: string | string[]) => {
        let n = 0;
        for (const k of Array.isArray(keys) ? keys : [keys]) {
          if (store.delete(k)) n++;
          if (meta.delete(k)) n++;
        }
        return n;
      }),
      rPush: vi.fn(async (k: string, element: string | string[]) => {
        const list = store.get(k) ?? [];
        list.push(...(Array.isArray(element) ? element : [element]));
        store.set(k, list);
        return list.length;
      }),
      lRange: vi.fn(async (k: string) => store.get(k) ?? []),
      lLen: vi.fn(async (k: string) => (store.get(k) ?? []).length),
      lTrim: vi.fn(async () => 'OK'),
      expire: vi.fn(async (k: string, ttl: number) => {
        if (store.has(k)) writtenListExpires.set(k, ttl);
        if (meta.has(k)) writtenMetaExpires.set(k, ttl);
        return 1;
      }),
      eval: vi.fn(async () => 1),
      multi: () => {
        throw new Error('not used');
      },
    } satisfies ThreadRedis;

    const threadKey = 'messages';
    const threadId = 't1';
    const tm = createThreadManager<{ id: string }>({
      redis,
      threadId,
      key: threadKey,
      idOf: (m) => m.id,
    });

    await tm.initialize();

    const expectedList = getThreadListKey(threadKey, threadId);
    const expectedMeta = getThreadMetaKey(threadKey, threadId);

    expect(meta.has(expectedMeta)).toBe(true);
    expect(writtenMetaExpires.get(expectedMeta)).toBe(THREAD_TTL_SECONDS);

    // Append uses rpush (idOf set → eval path; bypass eval for this check by
    // calling rpush path via no-idOf manager)
    const tm2 = createThreadManager<{ id: string }>({
      redis,
      threadId,
      key: threadKey,
    });
    await tm2.append([{ id: 'm1' }]);

    expect(store.has(expectedList)).toBe(true);
    expect(store.get(expectedList)).toEqual([JSON.stringify({ id: 'm1' })]);
    expect(writtenListExpires.get(expectedList)).toBe(THREAD_TTL_SECONDS);
  });
});

describe('thread lock', () => {
  const Thread = { threadKey: 'messages', threadId: 't1' };
  const LockKey = getThreadLockKey(Thread.threadKey, Thread.threadId);

  it('runs a second writer only once the first has released the thread', async () => {
    const redis = createThreadRedis();
    const order: string[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = withThreadLock(redis, Thread, async () => {
      order.push('first start');
      await held;
      order.push('first end');
    });
    await Promise.resolve();
    const second = withThreadLock(redis, Thread, async () => {
      order.push('second');
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await Promise.all([first, second]);

    expect(order).toEqual(['first start', 'first end', 'second']);
    expect(redis._store.has(LockKey)).toBe(false);
  });

  it('gives up when another writer keeps the thread past the wait', async () => {
    const redis = createThreadRedis();
    await redis.set(LockKey, 'someone-else');

    await expect(
      withThreadLock(redis, Thread, async () => 'ran', { waitMs: 0 }),
    ).rejects.toMatchObject({
      tag: 'redis.lock_busy',
      kind: 'operational',
      retryHint: 'transient',
      message: expect.stringContaining('stayed locked by another writer'),
    });
  });

  it("leaves a lock alone that is no longer the caller's", async () => {
    const redis = createThreadRedis();

    await withThreadLock(redis, Thread, async () => {
      // The lease lapsed and another writer took the thread.
      await redis.set(LockKey, 'someone-else');
    });

    expect(redis._store.get(LockKey)).toBe('someone-else');
  });

  it('leases any key the same way, and frees it after the work', async () => {
    const redis = createThreadRedis();
    const result = await withLock(
      redis,
      'org:o1:workbook-studio:fset_1:lock',
      async () => {
        expect(redis._store.has('org:o1:workbook-studio:fset_1:lock')).toBe(
          true,
        );
        return 'ran';
      },
    );
    expect(result).toBe('ran');
    expect(redis._store.has('org:o1:workbook-studio:fset_1:lock')).toBe(false);
  });
});
