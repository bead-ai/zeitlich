import type { RunTimeline } from './types.ts';

export const DEFAULT_MEMORY_CACHE_ENTRIES = 16;

export interface MemoryLruCache<T> {
  get(key: string): Promise<T | null>;
  set(key: string, value: T): Promise<void>;
  clear(): void;
  readonly size: number;
}

/** Keeps a compiled timeline between calls, so a thread is not decoded again for every read. */
export interface RunTimelineCache {
  get(key: string): Promise<RunTimeline | null>;
  set(key: string, timeline: RunTimeline): Promise<void>;
}

/** Holds the `maxEntries` most recently used values in process memory. */
export function createMemoryLruCache<T>({
  maxEntries = DEFAULT_MEMORY_CACHE_ENTRIES,
}: {
  maxEntries?: number;
} = {}): MemoryLruCache<T> {
  // A `Map` iterates in insertion order, so re-inserting on use keeps the
  // least recently used entry first.
  const store = new Map<string, T>();
  return {
    async get(key) {
      const value = store.get(key);
      if (value === undefined) return null;
      store.delete(key);
      store.set(key, value);
      return value;
    },
    async set(key, value) {
      store.delete(key);
      store.set(key, value);
      while (store.size > Math.max(1, maxEntries)) {
        const oldest = store.keys().next().value;
        if (oldest === undefined) break;
        store.delete(oldest);
      }
    },
    clear() {
      store.clear();
    },
    get size() {
      return store.size;
    },
  };
}

/** Holds the `maxEntries` most recently used timelines in process memory. */
export function createMemoryRunTimelineCache(
  options: { maxEntries?: number } = {},
): RunTimelineCache & MemoryLruCache<RunTimeline> {
  return createMemoryLruCache<RunTimeline>(options);
}
