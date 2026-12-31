/**
 * Turns a Redis unavailable reply, or a thread lease still held past its wait,
 * into the failure a thread activity throws.
 *
 * Storage under `lib/thread` keeps throwing the client error. The activity is
 * the boundary that has to call `toApplicationFailure`, or the interceptor
 * stamps `temporal.defect`. Every adapter's thread ops go through here.
 *
 * `initialize` deletes and rewrites the thread, so a repeat is safe. The
 * failure leaves `retryHint: transient` and the thread-op retry policy decides
 * whether to repeat it.
 */

import { toApplicationFailure } from '../../errors-temporal/index.ts';
import {
  RedisLockBusy,
  redisUnavailableClient,
  redisUnavailableReply,
} from '../../shared/errors/index.ts';

import type { ThreadOps } from '../../lib/session/types.ts';

type ThreadOp = (...args: never[]) => Promise<unknown>;

export function guardThreadOps<TContent>(
  ops: ThreadOps<TContent>,
): ThreadOps<TContent> {
  const guarded = { ...ops } as Record<keyof ThreadOps<TContent>, ThreadOp>;
  for (const name of Object.keys(ops) as (keyof ThreadOps<TContent>)[]) {
    const operation = guarded[name];
    guarded[name] = async (...args) => {
      try {
        return await operation(...args);
      } catch (error) {
        const failure =
          error instanceof RedisLockBusy
            ? error
            : (redisUnavailableReply(error) ?? redisUnavailableClient(error));
        if (failure) throw toApplicationFailure(failure);
        throw error;
      }
    };
  }
  return guarded as ThreadOps<TContent>;
}
