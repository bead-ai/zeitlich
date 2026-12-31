/**
 * Pluggable cold-tier interface for thread archives.
 *
 * Zeitlich's thread manager is a Redis-backed hot tier optimized for
 * the duration of a workflow run. A `ColdThreadStore` provides the
 * durable archive: each thread is serialized to a single
 * {@link ThreadSnapshot} blob (messages + persisted state slice +
 * dedup-id ledger) at session-exit time, and restored at session-entry
 * time when the workflow is resumed or forked.
 *
 * The contract is intentionally minimal — one read, one write, one
 * delete keyed by `(threadKey, threadId)`. Any storage backend that
 * can satisfy these three calls (S3, R2, GCS, Postgres, the local
 * filesystem, etc.) can plug into the same tiered manager.
 *
 * Concurrency assumption: zeitlich assumes a single active session
 * per `(threadKey, threadId)` at a time, so cold writes are
 * last-writer-wins; no compare-and-swap is required.
 */

import type { PersistedThreadState } from '../state/types.ts';

/**
 * Serialized form of a thread that can be written to and read from a
 * {@link ColdThreadStore}.
 *
 * `messages` is the list of raw-serialized message strings exactly as
 * they were stored in the Redis list — keeping the cold tier opaque
 * to the adapter-specific message envelope. `state` is the
 * {@link PersistedThreadState} that the session writes via
 * `saveThreadState` on every exit path, or `null` if none has been
 * written yet. `dedupIds` lets the tiered manager re-prime the
 * idempotent-append dedup markers when restoring, so a rewind retry
 * after a continue cannot accidentally re-append a message.
 */
export interface ThreadSnapshot {
  v: 1;
  messages: string[];
  state: PersistedThreadState | null;
  dedupIds: string[];
  /**
   * Adapter id held by the thread's meta key when the snapshot was taken,
   * carried through the cold tier so a flushed thread still reports which
   * envelope its messages use. Absent for snapshots written before the
   * marker existed (and for threads whose writer did not name its adapter).
   */
  adapter?: string;
}

/** Pluggable cold archive for thread snapshots. */
export interface ColdThreadStore {
  /**
   * Read the latest snapshot for `(threadKey, threadId)`, or return
   * `null` if no snapshot has ever been written.
   */
  read(threadKey: string, threadId: string): Promise<ThreadSnapshot | null>;
  /**
   * Persist `snapshot` as the latest archive for `(threadKey,
   * threadId)`. Overwrites any prior snapshot in place.
   */
  write(
    threadKey: string,
    threadId: string,
    snapshot: ThreadSnapshot,
  ): Promise<void>;
  /**
   * Permanently remove the archive for `(threadKey, threadId)`.
   * No-op if no snapshot exists.
   */
  delete(threadKey: string, threadId: string): Promise<void>;
}
