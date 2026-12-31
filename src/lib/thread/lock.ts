import { RedisLockBusy } from '../../shared/errors/index.ts';

import type { AgentThreadRef } from '../run-reader/find-threads.ts';
import { getThreadLockKey } from './keys.ts';
import type { ThreadRedis } from './types.ts';

// Long enough for a flush of a large thread to S3; a holder that dies frees
// the thread once it lapses.
const LOCK_LEASE_SECONDS = 120;
const LOCK_WAIT_MS = 60_000;
const LOCK_RETRY_MS = 200;

/** Deletes the lock only while it is still the caller's. */
export const RELEASE_THREAD_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs `work` while holding the lease at `lockKey`. Waits for a holder to
 * finish; throws when the lock stays taken past the wait, for the caller's
 * retry to try again. A holder that dies frees the key once the lease lapses.
 */
export async function withLock<T>(
  redis: ThreadRedis,
  lockKey: string,
  work: () => Promise<T>,
  options: { waitMs?: number } = {},
): Promise<T> {
  const token = crypto.randomUUID();
  const deadline = Date.now() + (options.waitMs ?? LOCK_WAIT_MS);
  while (
    (await redis.set(lockKey, token, {
      condition: 'NX',
      EX: LOCK_LEASE_SECONDS,
    })) !== 'OK'
  ) {
    if (Date.now() >= deadline) {
      throw new RedisLockBusy(lockKey);
    }
    await sleep(LOCK_RETRY_MS);
  }
  try {
    return await work();
  } finally {
    await redis.eval(RELEASE_THREAD_LOCK_SCRIPT, {
      keys: [lockKey],
      arguments: [token],
    });
  }
}

/**
 * The thread's lock, which hydrate, flush and an analysis written after the
 * run all take, so none of them reads a tier the other is moving or rewriting.
 */
export function withThreadLock<T>(
  redis: ThreadRedis,
  thread: AgentThreadRef,
  work: () => Promise<T>,
  options: { waitMs?: number } = {},
): Promise<T> {
  return withLock(
    redis,
    getThreadLockKey(thread.threadKey, thread.threadId),
    work,
    options,
  );
}
