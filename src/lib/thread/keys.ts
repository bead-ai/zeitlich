/**
 * Public helpers for zeitlich's Redis thread storage layout.
 *
 * These are the exact string-building primitives zeitlich's internal thread
 * manager uses for every adapter. Downstream consumers that need to read a
 * persisted thread (for evaluation, observability, admin tooling, etc.)
 * should use these helpers rather than reconstructing the key layout by
 * hand — the layout is versioned with this module, so upgrading zeitlich
 * keeps the consumer in sync.
 *
 * The layout is adapter-agnostic: every thread adapter stores messages the
 * same way.
 *
 * @example
 * ```typescript
 * import {
 *   getThreadListKey,
 *   getThreadMetaKey,
 *   THREAD_TTL_SECONDS,
 * } from 'zeitlich';
 *
 * const listKey = getThreadListKey('messages', threadId);
 * const metaKey = getThreadMetaKey('messages', threadId);
 * const ttl = await redis.ttl(listKey); // <= THREAD_TTL_SECONDS
 * ```
 */

/**
 * TTL (in seconds) applied to every thread list and thread meta key that
 * zeitlich's {@link createThreadManager} writes. Exposed so downstream
 * consumers can size their Redis retention / query windows to match.
 *
 * Current value: 90 days.
 */
export const THREAD_TTL_SECONDS = 60 * 60 * 24 * 90;

/**
 * Value written to the thread meta key when the writer did not name its
 * adapter. Threads created before the meta key carried an adapter id all
 * hold this placeholder, so reading it back means "adapter unknown" rather
 * than naming an adapter called `"1"`.
 */
export const LEGACY_META_MARKER = '1';

/**
 * Build the Redis list key that holds a thread's serialized messages.
 *
 * Mirrors the exact key used internally by zeitlich's thread manager,
 * so a consumer calling `redis.lRange(getThreadListKey(key, id), 0, -1)`
 * sees the same data the writer wrote.
 *
 * @param threadKey - Thread key (defaults to `"messages"` inside the
 *                    thread manager, but downstream adapters may pass
 *                    their own value).
 * @param threadId  - Thread id as provided to the thread manager.
 */
export function getThreadListKey(threadKey: string, threadId: string): string {
  return `${threadKey}:thread:${threadId}`;
}

/**
 * Build the Redis key that stores a thread's existence marker / metadata.
 *
 * Zeitlich treats the presence of this key as "thread has been
 * initialized"; append/load/fork/truncate operations fail when it is
 * missing. Consumers can use it as a cheap existence probe without
 * scanning the message list.
 *
 * @param threadKey - Thread key (defaults to `"messages"` inside the
 *                    thread manager, but downstream adapters may pass
 *                    their own value).
 * @param threadId  - Thread id as provided to the thread manager.
 */
export function getThreadMetaKey(threadKey: string, threadId: string): string {
  return `${threadKey}:meta:thread:${threadId}`;
}

/**
 * Build the Redis key that serializes the writers that move a thread between
 * tiers or rewrite it outside a session: hydrate, flush and an analysis
 * written after the run.
 */
export function getThreadLockKey(threadKey: string, threadId: string): string {
  return `${threadKey}:lock:thread:${threadId}`;
}

/**
 * Build the Redis key that stores a thread's persisted state slice
 * (tasks + custom state) written by zeitlich's session loop on every
 * exit path.
 *
 * Consumers can read this key with `redis.get(getThreadStateKey(key, id))`
 * and `JSON.parse` the result into a {@link PersistedThreadState}.
 *
 * @param threadKey - Thread key (defaults to `"messages"` inside the
 *                    thread manager, but downstream adapters may pass
 *                    their own value).
 * @param threadId  - Thread id as provided to the thread manager.
 */
export function getThreadStateKey(threadKey: string, threadId: string): string {
  return `${threadKey}:state:thread:${threadId}`;
}

/** Marks a message id as already appended, so a retried append skips it. */
export function getThreadMessageDedupKey(
  threadId: string,
  messageId: string,
): string {
  return `dedup-message:${messageId}:thread:${threadId}`;
}

/**
 * Marks a message id as discarded: an append batch it leads is refused whole.
 * Set by `discardFromId`, so a writer still holding the id (a model call that
 * was cancelled but finished anyway) cannot put it back.
 */
export function getThreadDiscardKey(
  threadId: string,
  messageId: string,
): string {
  return `discarded-message:${messageId}:thread:${threadId}`;
}
