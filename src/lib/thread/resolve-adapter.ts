/**
 * Adapter-agnostic lookup of the thread adapter a thread was written with.
 *
 * A thread's messages are stored in an adapter-specific envelope, so the
 * adapter that created a thread is the only one that can read it back. Every
 * adapter records its `ADAPTER_ID` in the thread's meta key on
 * `initialize()`, and the tiered manager carries that marker through the cold
 * tier, so a consumer deciding which adapter to resume or fork a thread with
 * can look the answer up here — without instantiating an adapter first.
 */

import type { ColdThreadStore } from './cold-store.ts';
import { getThreadMetaKey, LEGACY_META_MARKER } from './keys.ts';
import type { ThreadRedis } from './types.ts';

/** Configuration for {@link resolveThreadAdapter}. */
export interface ResolveThreadAdapterConfig {
  redis: ThreadRedis;
  /** Thread key the thread is stored under (e.g. `"messages"`). */
  threadKey: string;
  threadId: string;
  /**
   * Cold tier to consult when the thread is not hot (or predates the
   * marker). Omit for Redis-only deployments.
   */
  coldStore?: ColdThreadStore;
}

/**
 * Resolve the adapter id a thread was created with, reading the hot tier
 * first and falling back to the cold archive.
 *
 * Returns `null` when the adapter cannot be determined: the thread does not
 * exist, or it was written before adapters recorded their id. Callers should
 * treat `null` as "assume the adapter this deployment used historically"
 * rather than as an error.
 */
export async function resolveThreadAdapter(
  config: ResolveThreadAdapterConfig,
): Promise<string | null> {
  const { redis, threadKey, threadId, coldStore } = config;

  const marker = await redis.get(getThreadMetaKey(threadKey, threadId));
  if (marker != null && marker !== LEGACY_META_MARKER) return marker;

  if (!coldStore) return null;
  const snapshot = await coldStore.read(threadKey, threadId);
  return snapshot?.adapter ?? null;
}
