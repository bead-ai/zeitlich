import { log } from '../../runtime/workflow.ts';
import { handledTemporalFailure } from '../../errors-temporal/index.ts';

import type {
  ActionLogBundle,
  ActionLogEntry,
  ActionLogRelay,
  ActionLogRelayMode,
  ActionLogRelayPayload,
} from '../action-log/types.ts';

/**
 * Upper bound on entries per `actionLogAppend` signal. Bounds the payload;
 * a batch normally holds the handful of entries one activation produced.
 */
export const LIVE_RELAY_BATCH_MAX_ENTRIES = 50;

/** Upper bound on entries an `on-complete` child returns with its result. */
export const ON_COMPLETE_BUNDLE_MAX_ENTRIES = 500;

/**
 * Upper bound on the serialized size of an `on-complete` bundle. Temporal
 * warns at 512 KB per payload and refuses at 2 MB; the bundle shares the
 * child's result payload with everything else the child returns.
 */
export const ON_COMPLETE_BUNDLE_MAX_BYTES = 512 * 1024;

/**
 * Builds the child side of the relay for one subagent run.
 *
 * - `live` coalesces every entry pushed within one activation into a single
 *   signal (microtask batching — no timers, so no history events and
 *   nothing to replay), chunked at `LIVE_RELAY_BATCH_MAX_ENTRIES`. Sends are
 *   fire-and-forget; `flush()` drains and awaits them so the child can make
 *   sure its last batch reached the parent before completing.
 * - `on-complete` accumulates into a capped bundle the child returns with
 *   its result; the oldest entries are evicted first and counted in
 *   `dropped`. A child that fails has no result to carry it, so
 *   `flushOnFailure()` sends the bundle as signal batches instead.
 * - `none` does nothing.
 *
 * Entries pass through untouched, so `agent` attribution set at the origin
 * survives any number of hops.
 */
export function createActionLogRelay({
  mode,
  parentPath,
  childWorkflowId,
  send,
}: {
  mode: ActionLogRelayMode;
  parentPath: string[];
  childWorkflowId: string;
  /** Sends one batch to the parent, typically `parentHandle.signal(actionLogAppendSignal, payload)`. */
  send: (payload: ActionLogRelayPayload) => Promise<void>;
}): ActionLogRelay {
  // `Promise.resolve().then(...)` so a `send` that throws synchronously or
  // returns a bare value still lands in the same handling.
  const sendBatch = (payload: ActionLogRelayPayload): Promise<void> =>
    Promise.resolve()
      .then(() => send(payload))
      .catch((err: unknown) => {
        log.warn('Failed to relay action log entries to parent', {
          count: payload.entries.length,
          ...handledTemporalFailure('subagent.action_log_signal', err),
        });
      });

  if (mode === 'live') {
    const pending: ActionLogEntry[] = [];
    let pendingDropped = 0;
    let scheduled = false;
    const inflight = new Set<Promise<void>>();

    const track = (sent: Promise<void>): void => {
      inflight.add(sent);
      void sent.finally(() => {
        inflight.delete(sent);
      });
    };

    const drain = (): void => {
      scheduled = false;
      while (pending.length > 0) {
        const entries = pending.splice(0, LIVE_RELAY_BATCH_MAX_ENTRIES);
        // An eviction count reported below rides on the first batch out.
        const dropped = pendingDropped;
        pendingDropped = 0;
        track(
          sendBatch({
            childWorkflowId,
            entries,
            ...(dropped > 0 && { dropped }),
          }),
        );
      }
      if (pendingDropped > 0) {
        const dropped = pendingDropped;
        pendingDropped = 0;
        track(sendBatch({ childWorkflowId, entries: [], dropped }));
      }
    };

    const schedule = (): void => {
      if (!scheduled) {
        scheduled = true;
        void Promise.resolve().then(drain);
      }
    };

    // Loops rather than draining once: a grandchild's signal can land while
    // the last batch is in flight, and what it appended must go up too.
    const flush = async (): Promise<void> => {
      while (pending.length > 0 || pendingDropped > 0 || inflight.size > 0) {
        drain();
        await Promise.all([...inflight]);
      }
    };

    return {
      mode,
      parentPath,
      push(entry) {
        pending.push(entry);
        schedule();
      },
      markDropped(count) {
        if (count <= 0) return;
        pendingDropped += count;
        schedule();
      },
      flush,
      flushOnFailure: flush,
      bundle: () => undefined,
    };
  }

  if (mode === 'on-complete') {
    const entries: ActionLogEntry[] = [];
    const sizes: number[] = [];
    let bytes = 0;
    let dropped = 0;

    return {
      mode,
      parentPath,
      push(entry) {
        const size = JSON.stringify(entry).length;
        entries.push(entry);
        sizes.push(size);
        bytes += size;
        while (
          entries.length > 1 &&
          (entries.length > ON_COMPLETE_BUNDLE_MAX_ENTRIES ||
            bytes > ON_COMPLETE_BUNDLE_MAX_BYTES)
        ) {
          entries.shift();
          bytes -= sizes.shift() ?? 0;
          dropped += 1;
        }
      },
      markDropped(count) {
        if (count > 0) dropped += count;
      },
      flush: async () => undefined,
      async flushOnFailure() {
        if (entries.length === 0) {
          // A count with nothing left to send still marks the gap.
          if (dropped > 0) {
            await sendBatch({ childWorkflowId, entries: [], dropped });
          }
          return;
        }
        const batches: Promise<void>[] = [];
        for (let i = 0; i < entries.length; i += LIVE_RELAY_BATCH_MAX_ENTRIES) {
          batches.push(
            sendBatch({
              childWorkflowId,
              entries: entries.slice(i, i + LIVE_RELAY_BATCH_MAX_ENTRIES),
              // The eviction count rides once, on the first batch.
              ...(i === 0 && dropped > 0 && { dropped }),
            }),
          );
        }
        await Promise.all(batches);
      },
      bundle: (): ActionLogBundle => ({ entries: [...entries], dropped }),
    };
  }

  return {
    mode,
    parentPath,
    push: () => undefined,
    markDropped: () => undefined,
    flush: async () => undefined,
    flushOnFailure: async () => undefined,
    bundle: () => undefined,
  };
}
