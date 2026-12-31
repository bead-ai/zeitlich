/**
 * In-memory stand-in for a thread adapter's activities.
 *
 * A production workflow proxies its thread ops as `${adapterId}<Scope><Op>`
 * (`createThreadOpsProxy`), so the recorder registers under exactly those
 * names and the workflow runs unchanged. It mirrors the semantics of the real
 * adapters that matter to a session: `appendSystemMessage` starts the thread
 * over, appends are idempotent on their id, `forkThread` copies messages and
 * the persisted state slice, `truncateThread` drops a message and everything
 * after it, `discardMessage` does too and refuses the id from then on, and
 * `saveThreadState` keeps the slice a test reads back.
 *
 * Nothing here throws on a path a session takes, because thread activities
 * retry for a long time (`createThreadOpsProxy` defaults) and a retrying fake
 * would hide the defect for minutes. The one exception, forking a thread that
 * does not exist, is a test defect and fails non-retryably.
 */

import type { ForkedThread, ThreadOps } from '../lib/session/types.ts';
import type {
  JsonValue,
  LoadedThreadState,
  PersistedThreadState,
} from '../lib/state/types.ts';
import { pageOfThreadState } from '../lib/thread/paged-state.ts';
import {
  applyStateChanges,
  isStateChanges,
  omitStateFields,
} from '../lib/thread/state-changes.ts';
import type { ToolResultConfig } from '../lib/types.ts';

import { ApplicationFailure } from '@temporalio/common';

export type TranscriptEntry =
  | { kind: 'system'; id: string; content: unknown }
  | { kind: 'human'; id: string; content: unknown; prefix?: string }
  | { kind: 'agent'; id: string; message: unknown }
  | {
      kind: 'tool_result';
      id: string;
      toolCallId: string;
      toolName: string;
      content: JsonValue;
      prefix?: string;
    };

export interface ThreadTranscript {
  threadId: string;
  threadKey: string;
  entries: TranscriptEntry[];
  /** What `saveThreadState` last wrote; `null` until the first save. */
  state: PersistedThreadState | null;
  /** The thread this one was forked from, when it was. */
  forkedFrom?: string;
}

export interface ThreadOpCall {
  op: keyof ThreadOps;
  threadId: string;
  threadKey: string;
  args: unknown[];
}

export interface ThreadRecorder {
  /** The eleven `ThreadOps` as plain functions, usable in process. */
  readonly ops: ThreadOps<unknown>;
  /** Every op in call order, for sequencing assertions such as which id a rewind truncated from. */
  readonly log: readonly ThreadOpCall[];
  /**
   * Activities named as `adapter.createActivities(scope)` names them, e.g.
   * `anthropicMyAgentAppendHumanMessage`. `loadThreadState` reports
   * `adapterId` as the thread's adapter.
   */
  createActivities(
    adapterId: string,
    scope: string,
  ): Record<string, (...args: never[]) => Promise<unknown>>;
  /** Deep copy of a thread; throws when the thread was never written. */
  transcript(threadId: string, threadKey?: string): ThreadTranscript;
  transcripts(): ThreadTranscript[];
  /** Shorthand for `transcript(...).state`. */
  persistedState(
    threadId: string,
    threadKey?: string,
  ): PersistedThreadState | null;
  threadIds(): string[];
  reset(): void;
}

export interface ThreadRecorderOptions {
  /**
   * Stands in for an adapter's `onForkPrepareThread`: rewrites a forked
   * thread's entries, and `forkThread` then reports the ids that survived.
   */
  onForkPrepareThread?: (entries: TranscriptEntry[]) => TranscriptEntry[];
}

export const DEFAULT_THREAD_KEY = 'messages';

const THREAD_OP_NAMES = [
  'initializeThread',
  'appendHumanMessage',
  'appendToolResult',
  'appendAgentMessage',
  'appendSystemMessage',
  'forkThread',
  'truncateThread',
  'discardMessage',
  'loadThreadState',
  'saveThreadState',
  'hydrateThread',
  'flushThread',
] as const satisfies readonly (keyof ThreadOps)[];

const capitalize = (s: string): string =>
  s.charAt(0).toUpperCase() + s.slice(1);

const clone = <T>(value: T): T => structuredClone(value);

interface StoredThread {
  threadId: string;
  threadKey: string;
  entries: TranscriptEntry[];
  state: PersistedThreadState | null;
  forkedFrom?: string;
}

export function createThreadRecorder(
  options: ThreadRecorderOptions = {},
): ThreadRecorder {
  const threads = new Map<string, StoredThread>();
  const log: ThreadOpCall[] = [];
  /** `discardMessage` ids, refused from then on as the real adapters do. */
  const discarded = new Set<string>();

  const keyOf = (threadId: string, threadKey?: string): string =>
    `${threadId}:${threadKey ?? DEFAULT_THREAD_KEY}`;

  const ensure = (threadId: string, threadKey?: string): StoredThread => {
    const key = keyOf(threadId, threadKey);
    let thread = threads.get(key);
    if (!thread) {
      thread = {
        threadId,
        threadKey: threadKey ?? DEFAULT_THREAD_KEY,
        entries: [],
        state: null,
      };
      threads.set(key, thread);
    }
    return thread;
  };

  const record = (
    op: keyof ThreadOps,
    threadId: string,
    threadKey: string | undefined,
    args: unknown[],
  ): void => {
    log.push({
      op,
      threadId,
      threadKey: threadKey ?? DEFAULT_THREAD_KEY,
      args: clone(args),
    });
  };

  const discardedKey = (
    threadId: string,
    threadKey: string | undefined,
    messageId: string,
  ): string => `${keyOf(threadId, threadKey)}:${messageId}`;

  const append = (thread: StoredThread, entry: TranscriptEntry): void => {
    if (
      discarded.has(discardedKey(thread.threadId, thread.threadKey, entry.id))
    )
      return;
    if (thread.entries.some((existing) => existing.id === entry.id)) return;
    thread.entries.push(clone(entry));
  };

  const ops: ThreadOps<unknown> = {
    async initializeThread(threadId, threadKey) {
      record('initializeThread', threadId, threadKey, [threadId, threadKey]);
      ensure(threadId, threadKey).entries = [];
    },
    async appendHumanMessage(threadId, id, content, threadKey, appendOptions) {
      record('appendHumanMessage', threadId, threadKey, [
        threadId,
        id,
        content,
        threadKey,
        appendOptions,
      ]);
      append(ensure(threadId, threadKey), {
        kind: 'human',
        id,
        content,
        ...(appendOptions?.prefix && { prefix: appendOptions.prefix }),
      });
    },
    async appendToolResult(id, config: ToolResultConfig) {
      record('appendToolResult', config.threadId, config.threadKey, [
        id,
        config,
      ]);
      append(ensure(config.threadId, config.threadKey), {
        kind: 'tool_result',
        id,
        toolCallId: config.toolCallId,
        toolName: config.toolName,
        content: config.content,
        ...(config.prefix && { prefix: config.prefix }),
      });
    },
    async appendAgentMessage(threadId, id, message, threadKey) {
      record('appendAgentMessage', threadId, threadKey, [
        threadId,
        id,
        message,
        threadKey,
      ]);
      append(ensure(threadId, threadKey), { kind: 'agent', id, message });
    },
    async appendSystemMessage(threadId, id, content, threadKey) {
      record('appendSystemMessage', threadId, threadKey, [
        threadId,
        id,
        content,
        threadKey,
      ]);
      const thread = ensure(threadId, threadKey);
      thread.entries = [];
      append(thread, { kind: 'system', id, content });
    },
    async forkThread(
      sourceThreadId,
      targetThreadId,
      threadKey,
    ): Promise<ForkedThread | undefined> {
      record('forkThread', sourceThreadId, threadKey, [
        sourceThreadId,
        targetThreadId,
        threadKey,
      ]);
      const source = threads.get(keyOf(sourceThreadId, threadKey));
      if (!source) {
        throw ApplicationFailure.nonRetryable(
          `Thread recorder: cannot fork "${sourceThreadId}", it was never written`,
          'testing.thread_missing',
        );
      }
      const target = ensure(targetThreadId, threadKey);
      target.entries = clone(source.entries);
      target.state = clone(source.state);
      target.forkedFrom = sourceThreadId;
      if (!options.onForkPrepareThread) return undefined;
      target.entries = options.onForkPrepareThread(target.entries);
      return { messageIds: target.entries.map((entry) => entry.id) };
    },
    async truncateThread(threadId, messageId, threadKey) {
      record('truncateThread', threadId, threadKey, [
        threadId,
        messageId,
        threadKey,
      ]);
      const thread = threads.get(keyOf(threadId, threadKey));
      if (!thread) return;
      const index = thread.entries.findIndex((entry) => entry.id === messageId);
      if (index !== -1) thread.entries = thread.entries.slice(0, index);
    },
    async discardMessage(threadId, messageId, threadKey) {
      record('discardMessage', threadId, threadKey, [
        threadId,
        messageId,
        threadKey,
      ]);
      discarded.add(discardedKey(threadId, threadKey, messageId));
      const thread = threads.get(keyOf(threadId, threadKey));
      if (!thread) return;
      const index = thread.entries.findIndex((entry) => entry.id === messageId);
      if (index !== -1) thread.entries = thread.entries.slice(0, index);
    },
    async loadThreadState(
      threadId,
      threadKey,
      recordOptions,
    ): Promise<LoadedThreadState> {
      record('loadThreadState', threadId, threadKey, [threadId, threadKey]);
      return pageOfThreadState(
        'recorder',
        omitStateFields(
          clone(threads.get(keyOf(threadId, threadKey))?.state ?? null),
          recordOptions?.omit,
        ),
        recordOptions?.page,
      );
    },
    async saveThreadState(threadId, state, threadKey) {
      record('saveThreadState', threadId, threadKey, [
        threadId,
        state,
        threadKey,
      ]);
      const thread = ensure(threadId, threadKey);
      if (!isStateChanges(state)) {
        thread.state = clone(state);
        return {};
      }
      const applied = applyStateChanges(thread.state, clone(state));
      if ('conflicts' in applied) return { conflicts: applied.conflicts };
      thread.state = applied.state;
      return {};
    },
    async hydrateThread(threadId, threadKey) {
      record('hydrateThread', threadId, threadKey, [threadId, threadKey]);
    },
    async flushThread(threadId, threadKey) {
      record('flushThread', threadId, threadKey, [threadId, threadKey]);
    },
  };

  const transcript = (
    threadId: string,
    threadKey?: string,
  ): ThreadTranscript => {
    const thread = threads.get(keyOf(threadId, threadKey));
    if (!thread) {
      throw new Error(
        `Thread recorder: no thread "${threadId}" (key "${threadKey ?? DEFAULT_THREAD_KEY}"); known: ${[...threads.keys()].join(', ') || 'none'}`,
      );
    }
    return clone(thread);
  };

  return {
    ops,
    log,
    createActivities(adapterId, scope) {
      const prefix = `${adapterId}${capitalize(scope)}`;
      // `loadThreadState` names the adapter the thread was written with, and
      // the session reports it as the run's `threadAdapter`.
      const scoped: ThreadOps<unknown> = {
        ...ops,
        async loadThreadState(threadId, threadKey, loadOptions) {
          const loaded = await ops.loadThreadState(
            threadId,
            threadKey,
            loadOptions,
          );
          return { ...loaded, adapter: adapterId };
        },
      };
      return Object.fromEntries(
        THREAD_OP_NAMES.map((op) => [
          `${prefix}${capitalize(op)}`,
          scoped[op] as (...args: never[]) => Promise<unknown>,
        ]),
      );
    },
    transcript,
    transcripts: () => [...threads.values()].map(clone),
    persistedState: (threadId, threadKey) =>
      transcript(threadId, threadKey).state,
    threadIds: () => [...new Set([...threads.values()].map((t) => t.threadId))],
    reset() {
      threads.clear();
      discarded.clear();
      log.length = 0;
    },
  };
}
