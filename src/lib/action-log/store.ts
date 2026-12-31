import { toApplicationDefect } from '../../errors-temporal/index.ts';

import type { JsonValue } from '../state/types.ts';
import type {
  ActionLogAgent,
  ActionLogDraft,
  ActionLogEntry,
  ActionLogSnapshot,
} from './types.ts';

/**
 * Default bound on stored entries. A thousand entries at a few hundred bytes
 * each keeps a `getActionLog` page and the persisted thread slice well under
 * Temporal's payload warning while still holding a long run's worth of tool
 * calls; `dropped` says when it was not enough.
 */
export const DEFAULT_MAX_ACTION_LOG_ENTRIES = 1000;

export interface ActionLogEnableOptions {
  agent: ActionLogAgent;
  maxEntries?: number;
}

/**
 * The bounded, append-only buffer behind an agent's action log. Created
 * disabled: every write is a no-op until `enable` is called, which is what
 * lets recording be opt-in per session while the store itself always exists
 * on the state manager.
 */
export interface ActionLogStore {
  /**
   * Turns recording on with the attribution every entry recorded here will
   * carry. Idempotent — a second session on the same workflow (a thread
   * continued after `waiting_for_input`) re-enables without clearing what
   * the first recorded.
   */
  enable(options: ActionLogEnableOptions): void;
  isEnabled(): boolean;
  /**
   * Stamps `id`, `seq`, `at` and `agent` onto a draft and appends it.
   * Returns the stored entry, or `undefined` while the store is disabled.
   */
  record(draft: ActionLogDraft): ActionLogEntry | undefined;
  /**
   * Appends an entry recorded by another agent exactly as it arrived — no
   * restamping, and the local `seq` does not advance. No-op while disabled.
   */
  append(entry: ActionLogEntry): void;
  /** Records a free-form `note` entry. No-op while disabled. */
  note(label: string, data?: JsonValue): ActionLogEntry | undefined;
  /**
   * Loads the log persisted with a thread. Works whether or not the store is
   * enabled, so a session that does not record still carries the thread's
   * history forward into its own persisted slice. Entries already present
   * (by id) are skipped, `onAppend` listeners are not notified — history is
   * never re-relayed to a parent — and the bound is applied afterwards.
   * `onRestore` listeners get the entries that were added.
   */
  restore(snapshot: ActionLogSnapshot): void;
  /**
   * Subscribes to entries loaded by `restore`, in order, once per call that
   * added any. Returns the unsubscribe function.
   */
  onRestore(listener: (entries: ActionLogEntry[]) => void): () => void;
  /**
   * Subscribes to every successful write, own or appended. Returns the
   * unsubscribe function.
   */
  onAppend(listener: (entry: ActionLogEntry) => void): () => void;
  /**
   * Snapshot copy of the buffer. With `afterId`, only the entries recorded
   * after that id; the whole buffer when the id is unknown or already
   * evicted, which a caller detects by the first returned id.
   */
  list(afterId?: string): ActionLogEntry[];
  /** How many entries were evicted to stay within the bound. */
  dropped(): number;
  maxEntries(): number;
  /**
   * Adds evictions that happened before entries reached this store — an
   * `on-complete` child's bundle cap — so a reader can still tell the log
   * has a gap. No-op while disabled.
   */
  markDropped(count: number): void;
  /**
   * Subscribes to counts passed to `markDropped` — evictions reported from
   * below, which a relay forwards further up. The store's own bound is not
   * reported: what it evicts was already relayed when it was written.
   * Returns the unsubscribe function.
   */
  onDropped(listener: (count: number) => void): () => void;
  /** The attribution `record` stamps, once enabled. */
  getAgent(): ActionLogAgent | undefined;
}

/**
 * Creates a disabled store.
 *
 * Determinism: entry ids are `${workflowId}#${seq}`, deliberately not
 * `getShortId()`. The workflow PRNG also produces child workflow ids, and a
 * draw inserted before a `startChild` would change the child id computed on
 * replay of a run that started on older code — a non-determinism error.
 * Nothing here consumes it.
 */
export function createActionLogStore(): ActionLogStore {
  let enabled = false;
  let agent: ActionLogAgent | undefined;
  let maxEntries = DEFAULT_MAX_ACTION_LOG_ENTRIES;
  let seq = 0;
  let dropped = 0;
  const entries: ActionLogEntry[] = [];
  const listeners = new Set<(entry: ActionLogEntry) => void>();
  const droppedListeners = new Set<(count: number) => void>();
  const restoreListeners = new Set<(entries: ActionLogEntry[]) => void>();

  const evictExcess = (): void => {
    if (entries.length > maxEntries) {
      const excess = entries.length - maxEntries;
      entries.splice(0, excess);
      dropped += excess;
    }
  };

  // Restored entries recorded by this same workflow (a thread continued
  // within one run) must not collide with what gets recorded next.
  const continueSeqAfterOwnEntries = (): void => {
    if (!agent) return;
    for (const entry of entries) {
      if (entry.agent.workflowId === agent.workflowId && entry.seq > seq) {
        seq = entry.seq;
      }
    }
  };

  const push = (entry: ActionLogEntry): void => {
    entries.push(entry);
    evictExcess();
    for (const listener of listeners) listener(entry);
  };

  const record = (draft: ActionLogDraft): ActionLogEntry | undefined => {
    if (!enabled || !agent) return undefined;
    seq += 1;
    const entry = {
      ...draft,
      id: `${agent.workflowId}#${seq}`,
      seq,
      at: new Date().toISOString(),
      agent,
    };
    push(entry);
    return entry;
  };

  return {
    enable(options) {
      const bound = options.maxEntries ?? DEFAULT_MAX_ACTION_LOG_ENTRIES;
      if (!Number.isInteger(bound) || bound < 1) {
        throw toApplicationDefect(
          new Error(
            `actionLog.maxEntries must be a positive integer, got ${String(options.maxEntries)}`,
          ),
        );
      }
      enabled = true;
      agent = options.agent;
      maxEntries = bound;
      continueSeqAfterOwnEntries();
    },

    isEnabled: () => enabled,

    record,

    append(entry) {
      if (!enabled) return;
      push(entry);
    },

    note(label, data) {
      return record({
        kind: 'note',
        label,
        ...(data !== undefined && { data }),
      });
    },

    restore(snapshot) {
      const known = new Set(entries.map((entry) => entry.id));
      const added: ActionLogEntry[] = [];
      for (const entry of snapshot.entries) {
        if (known.has(entry.id)) continue;
        known.add(entry.id);
        entries.push(entry);
        added.push(entry);
      }
      if (snapshot.dropped > 0) dropped += snapshot.dropped;
      evictExcess();
      continueSeqAfterOwnEntries();
      if (added.length > 0) {
        for (const listener of restoreListeners) listener(added);
      }
    },

    onRestore(listener) {
      restoreListeners.add(listener);
      return () => {
        restoreListeners.delete(listener);
      };
    },

    markDropped(count) {
      if (!enabled || count <= 0) return;
      dropped += count;
      for (const listener of droppedListeners) listener(count);
    },

    onDropped(listener) {
      droppedListeners.add(listener);
      return () => {
        droppedListeners.delete(listener);
      };
    },

    onAppend(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    list(afterId) {
      if (afterId === undefined) return [...entries];
      const index = entries.findIndex((entry) => entry.id === afterId);
      return index === -1 ? [...entries] : entries.slice(index + 1);
    },

    dropped: () => dropped,

    maxEntries: () => maxEntries,

    getAgent: () => agent,
  };
}
