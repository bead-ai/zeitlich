import { getThreadListKey, getThreadMetaKey } from '../thread/keys.ts';
import {
  createFakeRedis,
  createMemoryColdStore,
} from '../thread/test-utils.ts';
import {
  type ReadThreadSnapshotResult,
  readAgentRun,
  readThreadSnapshot,
} from './read-agent-run.ts';
import { createReadGate, scopeReadGate } from './read-gate.ts';

import type { Client } from '@temporalio/client';
import { WorkflowNotFoundError } from '@temporalio/common';
import { describe, expect, it } from 'vitest';

describe('readAgentRun', () => {
  /** A client that no longer has the run, as past retention. */
  const agedOutClient = {
    workflow: {
      getHandle: (workflowId: string) => ({
        describe: async () => {
          throw new WorkflowNotFoundError('not found', workflowId, undefined);
        },
      }),
    },
  } as unknown as Client;

  const ref = { threadKey: 'messages', threadId: 't1' };

  it('reads a thread from the hot tier ahead of its older archive', async () => {
    // A session continued an archived thread and is still appending to Redis.
    const coldStore = createMemoryColdStore();
    await coldStore.write(ref.threadKey, ref.threadId, {
      v: 1,
      messages: ['{"id":"m1"}'],
      state: null,
      dedupIds: [],
    });
    const hot = createFakeRedis();
    await hot.set(getThreadMetaKey(ref.threadKey, ref.threadId), 'anthropic');
    await hot.rPush(getThreadListKey(ref.threadKey, ref.threadId), [
      '{"id":"m1"}',
      '{"id":"m2"}',
    ]);

    const run = await readAgentRun({
      client: agedOutClient,
      workflowId: 'wf-1',
      threads: [ref],
      coldStore,
      hot,
    });

    expect(run.threads).toEqual([
      {
        ...ref,
        source: 'hot',
        adapter: 'anthropic',
        messages: [{ id: 'm1' }, { id: 'm2' }],
      },
    ]);
  });

  it('reads the archive when a flush clears the hot tier mid-read', async () => {
    const coldStore = createMemoryColdStore();
    await coldStore.write(ref.threadKey, ref.threadId, {
      v: 1,
      messages: ['{"id":"m1"}'],
      state: null,
      dedupIds: [],
    });
    const hot = createFakeRedis();
    await hot.set(getThreadMetaKey(ref.threadKey, ref.threadId), 'anthropic');
    await hot.rPush(
      getThreadListKey(ref.threadKey, ref.threadId),
      '{"id":"m1"}',
    );
    // The flush's single DEL lands after the marker was read, before the list.
    const lRange = hot.lRange.bind(hot);
    hot.lRange = async (key, start, stop) => {
      await hot.del([
        getThreadListKey(ref.threadKey, ref.threadId),
        getThreadMetaKey(ref.threadKey, ref.threadId),
      ]);
      return lRange(key, start, stop);
    };

    const run = await readAgentRun({
      client: agedOutClient,
      workflowId: 'wf-1',
      threads: [ref],
      coldStore,
      hot,
    });

    expect(run.threads[0]).toMatchObject({
      source: 'cold',
      messages: [{ id: 'm1' }],
    });
  });

  it('falls back to the archive once the hot tier is cleared', async () => {
    const coldStore = createMemoryColdStore();
    await coldStore.write(ref.threadKey, ref.threadId, {
      v: 1,
      messages: ['{"id":"m1"}'],
      state: null,
      dedupIds: [],
    });

    const run = await readAgentRun({
      client: agedOutClient,
      workflowId: 'wf-1',
      threads: [ref],
      coldStore,
      hot: createFakeRedis(),
    });

    expect(run.status).toBe('UNKNOWN');
    expect(run.threads[0]).toMatchObject({
      source: 'cold',
      messages: [{ id: 'm1' }],
    });
  });
});

describe('read gate', () => {
  const deferred = () => {
    let resolve!: (value: string) => void;
    const promise = new Promise<string>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };

  it('gives concurrent callers of one key a single read', async () => {
    const gate = createReadGate<string>({ maxConcurrent: 2 });
    const pending = deferred();
    let reads = 0;
    const read = () => {
      reads++;
      return pending.promise;
    };

    const calls = [
      gate.run('a', read),
      gate.run('a', read),
      gate.run('a', read),
    ];
    pending.resolve('a');

    expect(await Promise.all(calls)).toEqual(['a', 'a', 'a']);
    expect(reads).toBe(1);
  });

  it('reads a key afresh once its read has settled', async () => {
    const gate = createReadGate<string>({ maxConcurrent: 1 });
    let reads = 0;
    const read = async () => {
      reads++;
      return 'a';
    };

    await gate.run('a', read);
    await gate.run('a', read);

    expect(reads).toBe(2);
  });

  it('holds distinct keys past the bound until a slot frees', async () => {
    const gate = createReadGate<string>({ maxConcurrent: 2 });
    const [a, b, c] = [deferred(), deferred(), deferred()];
    const started: string[] = [];
    const run = (key: string, pending: ReturnType<typeof deferred>) =>
      gate.run(key, () => {
        started.push(key);
        return pending.promise;
      });

    const calls = [run('a', a), run('b', b), run('c', c)];
    await Promise.resolve();
    expect(started).toEqual(['a', 'b']);

    a.resolve('a');
    await calls[0];
    await Promise.resolve();
    expect(started).toEqual(['a', 'b', 'c']);

    b.resolve('b');
    c.resolve('c');
    await Promise.all(calls);
  });

  it('frees the slot when a read fails', async () => {
    const gate = createReadGate<string>({ maxConcurrent: 1 });

    await expect(
      gate.run('a', () => Promise.reject(new Error('cold store down'))),
    ).rejects.toThrow('cold store down');

    await expect(gate.run('a', async () => 'a')).resolves.toBe('a');
  });

  it('scopeReadGate never shares a read across scopes', async () => {
    const gate = createReadGate<string>({ maxConcurrent: 2 });
    const pending = deferred();
    const orgA = scopeReadGate(gate, 'org:a');
    const orgB = scopeReadGate(gate, 'org:b');

    const fromB = orgB.run('org:b:messages/t', () => pending.promise);
    const fromA = orgA.run('org:b:messages/t', async () => 'absent');
    pending.resolve('b thread');

    expect(await fromA).toBe('absent');
    expect(await fromB).toBe('b thread');
  });

  it('readThreadSnapshot with a gate fetches a thread once for concurrent readers', async () => {
    const store = createMemoryColdStore();
    await store.write('messages', 't', {
      v: 1,
      messages: [],
      state: null,
      dedupIds: [],
    });
    let fetches = 0;
    const coldStore = {
      read: (threadKey: string, threadId: string) => {
        fetches++;
        return store.read(threadKey, threadId);
      },
    };
    const snapshotGate = createReadGate<ReadThreadSnapshotResult>({
      maxConcurrent: 1,
    });
    const ref = { threadKey: 'messages', threadId: 't' };

    const reads = await Promise.all([
      readThreadSnapshot(ref, { coldStore, snapshotGate }),
      readThreadSnapshot(ref, { coldStore, snapshotGate }),
    ]);

    expect(fetches).toBe(1);
    expect(reads[0]).toBe(reads[1]);
    expect(reads[0]?.source).toBe('cold');
  });
});
