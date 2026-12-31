import { createSandboxCalls } from './calls.ts';

import { expect, it, vi } from 'vitest';

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

it('starts one sandbox for the calls that need it, and gives it to a call that does not once it has started, without making that call wait', async () => {
  const starting = deferred<string>();
  const start = vi.fn(() => starting.promise);
  const lazy = createSandboxCalls(start);

  expect(await lazy.run(undefined, async (id) => id)).toBeUndefined();
  const both = Promise.all([
    lazy.run('start', async (id) => id),
    lazy.run('start', async (id) => id),
  ]);
  expect(await lazy.run(undefined, async (id) => id)).toBeUndefined();
  starting.resolve('sb-1');
  expect(await both).toEqual(['sb-1', 'sb-1']);
  expect(await lazy.run(undefined, async (id) => id)).toBe('sb-1');
  expect(start).toHaveBeenCalledOnce();
  expect(await lazy.settled()).toBe('sb-1');
});

it('runs an ordered call in turn with the start, so a file it writes is copied by one of the two', async () => {
  const order: string[] = [];
  const writing = deferred<void>();
  const lazy = createSandboxCalls(async () => {
    order.push('start');
    return 'sb-1';
  });

  const written = lazy.run('ordered', async (id) => {
    await writing.promise;
    order.push(`write in ${id}`);
  });
  const ran = lazy.run('start', async (id) => {
    order.push(`run in ${id}`);
  });
  writing.resolve();
  await Promise.all([written, ran]);

  expect(order).toEqual(['write in undefined', 'start', 'run in sb-1']);
  expect(await lazy.run('ordered', async (id) => id)).toBe('sb-1');
});

it('tries again on the next call when a start made no sandbox', async () => {
  const start = vi
    .fn<() => Promise<string | undefined>>()
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce('sb-2');
  const lazy = createSandboxCalls(start);

  expect(await lazy.run('start', async (id) => id)).toBeUndefined();
  expect(await lazy.run('start', async (id) => id)).toBe('sb-2');
});

it('runs ordered calls in turn without a lazy sandbox, a call that needs the sandbox after them, and the rest at once', async () => {
  const order: string[] = [];
  const first = deferred<void>();
  const calls = createSandboxCalls();

  const written = calls.run('ordered', async (id) => {
    await first.promise;
    order.push(`first write in ${id}`);
  });
  const second = calls.run('ordered', async () => {
    order.push('second write');
  });
  await calls.run(undefined, async () => {
    order.push('read');
  });
  const command = calls.run('start', async (id) => {
    order.push(`command in ${id}`);
  });
  first.resolve();
  await Promise.all([written, second, command]);

  expect(order).toEqual([
    'read',
    'first write in undefined',
    'second write',
    'command in undefined',
  ]);
});

it('runs a call that needs the started sandbox after the ordered calls before it, and the calls that need it side by side', async () => {
  const order: string[] = [];
  const writing = deferred<void>();
  const calls = createSandboxCalls(async () => 'sb-1');
  expect(await calls.run('start', async (id) => id)).toBe('sb-1');

  const written = calls.run('ordered', async () => {
    await writing.promise;
    order.push('write');
  });
  const held = deferred<void>();
  const first = calls.run('start', async (id) => {
    await held.promise;
    order.push(`first in ${id}`);
  });
  const second = calls.run('start', async (id) => {
    order.push(`second in ${id}`);
  });
  // Gives the start calls time to overtake the unfinished write.
  await new Promise((settle) => setTimeout(settle, 0));
  writing.resolve();
  await Promise.all([written, second]);
  held.resolve();
  await first;

  expect(order).toEqual(['write', 'second in sb-1', 'first in sb-1']);
});

it('begins an ordered call before the calls after it when no start is under way', async () => {
  const begun: string[] = [];
  const calls = createSandboxCalls(async () => 'sb-1');

  const ordered = calls.run('ordered', async () => begun.push('ordered'));
  const other = calls.run(undefined, async () => begun.push('other'));
  await Promise.all([ordered, other]);

  expect(begun).toEqual(['ordered', 'other']);
});

it('gives a call with no use the start under way, without waiting on it', async () => {
  const starting = deferred<string>();
  const calls = createSandboxCalls(() => starting.promise);
  const bash = calls.run('start', async (id) => id);

  const given = await calls.run(undefined, async (id, pending) => ({
    id,
    pending,
  }));
  expect(given.id).toBeUndefined();

  starting.resolve('sb-1');
  expect(await given.pending).toBe('sb-1');
  expect(await bash).toBe('sb-1');
  expect(
    await calls.run(undefined, async (id, pending) => [id, pending]),
  ).toEqual(['sb-1', undefined]);
});
