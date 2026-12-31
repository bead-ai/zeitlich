import type { ActionLogStore } from '../action-log/store.ts';
import type {
  ActionLogEntry,
  ActionLogPage,
  ActionLogQueryArgs,
  ActionLogSnapshot,
} from '../action-log/types.ts';
import type { MemoryNoticeRecord } from '../memory/types.ts';
import type { SidecarRecord } from '../sidecar/record.ts';
import type { AgentStream } from '../stream/agent-stream.ts';
import type { ThreadLineage } from '../thread/lineage.ts';
import type { RequestPrefixes } from '../thread/request-prefix.ts';
import type { ToolDefinition } from '../tool-router/types.ts';
import type {
  AgentBrowserSessionEntry,
  AgentStatus,
  BaseAgentState,
  ModelRoute,
  SerializableToolDefinition,
  SessionUsage,
  TokenUsage,
  WorkflowTask,
} from '../types.ts';
import type { FileNoticeRecord } from '../virtual-fs/changes.ts';
import type { FileEntry, FileEntryMetadata } from '../virtual-fs/types.ts';

import type { UpdateDefinition } from '@temporalio/common';
import type { QueryDefinition } from '@temporalio/workflow';
import type { z } from 'zod';

/**
 * JSON primitive types that Temporal can serialize
 */
export type JsonPrimitive = string | number | boolean | null | undefined;

/**
 * JSON-serializable value (recursive type for Temporal compatibility)
 */
export type JsonValue =
  JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

/**
 * Type constraint ensuring T only contains JSON-serializable values.
 * Use this for custom state to ensure Temporal workflow compatibility.
 *
 * Allows: primitives, arrays, plain objects, and JsonValue
 * Rejects: functions, symbols, undefined, class instances with methods
 */
export type JsonSerializable<T> = {
  [K in keyof T]: JsonSerializableValue<T[K]>;
};

type JsonSerializableValue<V> = V extends JsonValue
  ? V
  : V extends (infer U)[]
    ? JsonSerializableValue<U>[]
    : V extends object
      ? JsonSerializable<V>
      : never;

/**
 * Full state type combining base state with custom state.
 *
 * `tasks` is replaced with `WorkflowTask[]`: the base field models the
 * manager's internal `Map<string, WorkflowTask>` (used to seed
 * `initialState`), but `buildState()` serializes it as an array for the
 * query/snapshot consumers actually read.
 */
export interface AgentProgress {
  status: AgentStatus;
  tasks: WorkflowTask[];
}

export type AgentState<TCustom extends JsonSerializable<TCustom>> = Omit<
  BaseAgentState,
  'tasks'
> &
  TCustom & { tasks: WorkflowTask[] };

/**
 * Input accepted by {@link AgentStateManager.mergeUpdate}. Identical to
 * `AgentState` except for `tasks`: callers rehydrate the task map itself
 * (e.g. from a persisted slice or a subagent's reported state) as a
 * `Map<string, WorkflowTask>`, not the array `AgentState` serializes for
 * query/snapshot readers.
 *
 * `browserSessions`, `fileTree` and `virtualFsCtx` are omitted: they have
 * dedicated storage, written through `upsertBrowserSession` and
 * `setVirtualFs`.
 */
export type AgentStateUpdate<TCustom extends JsonSerializable<TCustom>> =
  Partial<
    Omit<
      AgentState<TCustom>,
      'tasks' | 'browserSessions' | 'fileTree' | 'virtualFsCtx'
    >
  > & {
    tasks?: Map<string, WorkflowTask>;
  };

/**
 * Combines the value already in custom state with the one an inbound state
 * update carries for the same key, returning what should be stored.
 *
 * `current` is whatever `get(key)` would return at that moment, so it can be
 * `undefined` for a key the initial state didn't seed.
 */
export type StateUpdateResolver<TValue> = (
  current: TValue,
  incoming: TValue,
) => TValue;

/**
 * Per-key merge strategies for inbound state updates (a tool handler's or
 * subagent's `stateUpdate`), passed to `createAgentStateManager`. Keys without
 * an entry keep the default last-write-wins behaviour.
 *
 * Resolvers apply only to {@link AgentStateManager.mergeCustomUpdate} — the
 * path inbound updates travel. Explicit `set`/`mergeUpdate` writes (including
 * thread rehydration, which restores an already-resolved value) stay
 * authoritative.
 */
export type StateUpdateResolvers<TCustom> = {
  [K in keyof TCustom]?: StateUpdateResolver<TCustom[K]>;
};

/**
 * Combines the value a key had when this run's baseline was captured
 * (`inherited`) with its current value, returning the slice this run itself
 * produced. Passed to `createAgentStateManager` under `localState`.
 *
 * Unlike {@link StateUpdateResolver}, this returns the *local* slice, not a
 * merged value — e.g. for an accumulating array key, `(inherited, current) =>
 * current.slice(inherited.length)`. See `appendedItems` / `newItemsBy` for
 * ready-made selectors covering the common append/dedupe shapes.
 */
export type LocalStateSelector<TValue> = (
  inherited: TValue,
  current: TValue,
) => TValue;

/**
 * Per-key local-state selectors, passed to `createAgentStateManager`. A key
 * with a selector here can be read with `AgentStateManager.getLocal` /
 * `getInherited`; a key without one throws from `getLocal` — there is no
 * default, since "local" has no generic meaning for an arbitrary value (a
 * scalar's "local part" is not well-defined the way an array's is).
 */
export type LocalStateSelectors<TCustom> = {
  [K in keyof TCustom]?: LocalStateSelector<TCustom[K]>;
};

/**
 * The slice of agent state that is persisted alongside the thread in the
 * thread store (e.g. Redis) so that a workflow can terminate, store its
 * state, and be continued or forked later with that state rehydrated.
 *
 * Only fields that make sense to carry across workflow runs belong here.
 * Runtime bookkeeping like status, version, turns, tools, the file tree, token
 * counters, and the system prompt is intentionally NOT rehydrated — each run
 * rebuilds those from scratch. The system prompt and tools are kept apart in
 * `requestPrefixes`, for readers only.
 */
export interface PersistedThreadState {
  /** Task map serialized as entries so it round-trips through JSON. */
  tasks: [string, WorkflowTask][];
  /** All custom state fields declared by the caller. */
  custom: Record<string, JsonValue>;
  /**
   * The route the thread's model calls are fixed to. Absent on a slice saved
   * before the thread's first call succeeded, and on threads persisted before
   * routes were recorded.
   */
  modelRoute?: ModelRoute;
  /**
   * The thread's action log, bounded the same way as in memory. Absent when
   * nothing was ever recorded on the thread, and on slices saved before the
   * log existed.
   */
  actionLog?: ActionLogSnapshot;
  /**
   * What the model on this thread was told about files, one record per
   * notice. Written only by sessions with `virtualFs.fileChanges`, so a
   * resumed or forked thread can be told what changed since, and a fork that
   * cut a notice's message tells it again. Absent on other threads.
   */
  fileNotices?: FileNoticeRecord[];
  /**
   * What the model on this thread was told of its memory, one record per
   * notice. Written only by sessions with `memory`, so a resumed or forked
   * thread is told what changed since, and a fork that cut a notice's message
   * tells it again. Absent on other threads.
   */
  memoryNotices?: MemoryNoticeRecord[];
  /**
   * Which executions wrote the thread and, for a fork, where it came from.
   * Written by every session since ledgers existed; absent on older threads.
   */
  lineage?: ThreadLineage;
  /**
   * What the sidecar analyser wrote about the thread: an entry per call and
   * the last execution's final analysis. Absent when no session ran one.
   */
  sidecar?: SidecarRecord;
  /**
   * By the fingerprint a ledger writer names; only for writers the ledger
   * holds. Absent on threads saved before prefixes were kept.
   */
  requestPrefixes?: RequestPrefixes;
}

/**
 * An array given by its differences from the stored copy, so a save sends the
 * items that changed rather than the whole array.
 */
export interface PersistedArrayChange {
  /**
   * Fingerprint of the stored array the change was made against. A store
   * holding another array has been written meanwhile and refuses the change.
   */
  base: string;
  length: number;
  /** `[index, item]` for each item that is new or differs from the stored one. */
  set: [number, JsonValue][];
}

export type PersistedValueChange =
  { value: JsonValue } | { array: PersistedArrayChange };

/**
 * What a session saves in place of a {@link PersistedThreadState}: only what
 * differs from the slice already stored for the thread, which the store
 * applies to its copy. A field left out is unchanged.
 */
export interface PersistedThreadStateChanges {
  /** Tells changes from a whole slice. */
  changes: 1;
  tasks?: [string, WorkflowTask][];
  /** By key; `delete` removes a key the stored slice holds. */
  custom?: Record<string, PersistedValueChange | { delete: true }>;
  modelRoute?: ModelRoute;
  /** Entries the stored log lacks, kept to `maxEntries` by evicting the oldest. */
  actionLog?: {
    append: ActionLogEntry[];
    dropped: number;
    maxEntries: number;
  };
  fileNotices?: PersistedValueChange;
  memoryNotices?: MemoryNoticeRecord[];
  lineage?: ThreadLineage;
  sidecar?: SidecarRecord;
  /** Prefixes the stored slice lacks; the stored ones stay. */
  requestPrefixes?: RequestPrefixes;
}

export interface SaveThreadStateResult {
  /**
   * What the changes were refused for: a custom key, or `fileNotices`, whose
   * stored value was rewritten by another writer since the changes were made.
   * Nothing was saved; the caller sends those values whole.
   */
  conflicts?: string[];
}

/** Fields {@link ThreadOps.loadThreadState} can leave out of what it returns. */
export type OmittableStateField =
  | 'actionLog'
  | 'custom'
  | 'fileNotices'
  | 'memoryNotices'
  | 'requestPrefixes'
  | 'sidecar';

export interface LoadThreadStateOptions {
  /**
   * Left out of the returned slice and kept in the store. `custom` comes back
   * empty. A session saving {@link PersistedThreadStateChanges} keeps what it
   * did not load.
   */
  omit?: OmittableStateField[];
  page?: number;
}

export interface ThreadStatePage {
  index: number;
  count: number;
  length: number;
  version: string;
  text: string;
}

/**
 * Result of {@link ThreadOps.loadThreadState}. Bundles the persisted slice
 * (or `null` when none has been saved yet) with the id of the thread adapter
 * that produced it — the adapter's `ADAPTER_ID` const. The adapter id is not
 * persisted; each adapter stamps its own at load time, so callers can surface
 * which adapter backs a thread without hardcoding it.
 */
export interface LoadedThreadState {
  /** Adapter id of the thread adapter (its `ADAPTER_ID` const). */
  adapter: string;
  /** The persisted state slice, or `null` if none has been saved yet. */
  state: PersistedThreadState | null;
  page?: ThreadStatePage;
}

/**
 * Agent state manager interface
 * Note: Temporal handlers must be set up in the workflow file due to
 * Temporal's workflow isolation requirements. This manager provides
 * the state and helpers needed for those handlers.
 */
export interface AgentStateManager<
  TCustom extends JsonSerializable<TCustom>,
  TFileMeta = FileEntryMetadata,
> {
  /** Typed query definition registered for this agent's state */
  readonly stateQuery: QueryDefinition<AgentState<TCustom>>;
  /** Typed update definition registered for waiting on this agent's state change */
  readonly stateChangeUpdate: UpdateDefinition<AgentState<TCustom>, [number]>;
  /**
   * Typed query definition for reading the action log, incrementally with
   * `afterId`. The log is kept off `getAgentState` so that activities which
   * read the full state on every call do not carry it along.
   */
  readonly actionLogQuery: QueryDefinition<
    ActionLogPage,
    [ActionLogQueryArgs | undefined]
  >;
  /**
   * The agent's action log. Disabled until `createSession` enables it from
   * `SessionConfig.actionLog`; while disabled, `note()` is a no-op returning
   * `undefined`. Every write bumps `version`, so a `waitForAgentStateChange`
   * waiter can follow up with `getActionLog({ afterId })`.
   */
  readonly actionLog: ActionLogStore;
  /**
   * The workflow's live stream, when the manager was created with `stream`.
   * The session publishes thread messages to it; the action log publishes
   * itself. Call `stream.stateForContinueAsNew()` before continuing as new
   * and pass the result back as `stream.priorState`.
   */
  readonly stream: AgentStream | undefined;

  /** Get current status */
  getStatus(): AgentStatus;
  /** Check if agent is running */
  isRunning(): boolean;
  /** Check if agent is in terminal state */
  isTerminal(): boolean;
  /** Get current state version */
  getVersion(): number;

  /** Set status to RUNNING */
  run(): void;
  /** Set status to WAITING_FOR_INPUT */
  waitForInput(): void;
  /** Set status to COMPLETED */
  complete(): void;
  /** Set status to FAILED */
  fail(): void;
  /** Set status to CANCELLED */
  cancel(): void;

  /** Increment state version (call after state changes) */
  incrementVersion(): void;

  /** Increment turns (call after each turn) */
  incrementTurns(): void;

  /** Get current turns */
  getTurns(): number;

  /** Get the system prompt */
  getSystemPrompt(): unknown;

  /**
   * How a session hands its rendered prompt to the model activity; set a
   * prompt with `createSession`'s `systemPrompt`.
   */
  setSystemPrompt(newSystemPrompt: unknown): void;

  /** The route the thread's model calls are fixed to, if decided yet. */
  getModelRoute(): ModelRoute | undefined;

  /** Fix the route the thread's model calls use. Persisted with the slice. */
  setModelRoute(route: ModelRoute): void;

  /**
   * The virtual filesystem's tree as last resolved, or empty when the session
   * has none.
   */
  getFileTree(): FileEntry<TFileMeta>[];

  /** Set by the session each time it resolves its virtual filesystem. */
  setVirtualFs(virtualFs: {
    fileTree: FileEntry<TFileMeta>[];
    ctx: unknown;
  }): void;

  /** What the model was told about files, if tracked. */
  getFileNotices(): FileNoticeRecord[] | undefined;

  /** Record what the model was told about files. Persisted with the slice. */
  setFileNotices(records: FileNoticeRecord[]): void;

  /** What the model was told of its memory, if the session has any. */
  getMemoryNotices(): MemoryNoticeRecord[] | undefined;

  /** Record what the model was told of its memory. Persisted with the slice. */
  setMemoryNotices(records: MemoryNoticeRecord[]): void;

  /** The thread's lineage ledger, once the session has set it. */
  getLineage(): ThreadLineage | undefined;

  /** Replace the thread's lineage ledger. Persisted with the slice. */
  setLineage(ledger: ThreadLineage): void;

  /** The sidecar's record, once a session has set it. */
  getSidecar(): SidecarRecord | undefined;

  /** Replace the sidecar's record. Persisted with the slice. */
  setSidecar(record: SidecarRecord): void;

  getRequestPrefixes(): RequestPrefixes | undefined;

  /** Persisted less any prefix no ledger writer names. */
  setRequestPrefixes(prefixes: RequestPrefixes): void;

  /** Get a custom state value by key */
  get<K extends keyof TCustom>(key: K): TCustom[K];

  /** Set a custom state value by key */
  set<K extends keyof TCustom>(key: K, value: TCustom[K]): void;

  /** Bulk-merge a partial update into custom state */
  mergeUpdate(update: AgentStateUpdate<TCustom>): void;

  /**
   * Shallow-merge custom state without interpreting reserved state fields.
   * This is the path inbound `stateUpdate`s travel, so any key with a
   * {@link StateUpdateResolvers} entry merges through its resolver instead of
   * being overwritten.
   */
  mergeCustomUpdate(update: Partial<TCustom>): void;

  /**
   * Snapshots the current value of every key with a {@link LocalStateSelectors}
   * entry as this run's baseline for {@link getLocal} / {@link getInherited}.
   *
   * Called once by `createSession`'s `runSession`, right after thread
   * rehydration (`fork`/`continue`) or with the freshly-seeded initial state
   * (`new`) — so the baseline is exactly "what this run inherited" before it
   * produces anything of its own. A manager also seeds the baseline at
   * construction time, so `getLocal` still answers correctly for callers that
   * never invoke a session (e.g. unit tests).
   */
  markInherited(): void;

  /**
   * The slice of `key` this run produced itself, per its
   * {@link LocalStateSelectors} entry — the current value with whatever was
   * present at the last {@link markInherited} call subtracted out.
   *
   * Throws if `key` has no `localState` selector: unlike `stateUpdateResolvers`,
   * there is no last-write-wins default, since "local" is not well-defined for
   * an arbitrary value.
   */
  getLocal<K extends keyof TCustom>(key: K): TCustom[K];

  /** The value `key` held at the last {@link markInherited} call. */
  getInherited<K extends keyof TCustom>(key: K): TCustom[K];

  /**
   * Typed identity over a partial custom-state object, narrowing it to the
   * `Record<string, JsonValue>` shape `ToolHandlerResponse.stateUpdate` /
   * `SubagentHandlerResponse.stateUpdate` expect. Lets a workflow build a
   * `stateUpdate` from typed values (e.g. `getLocal` results) without an
   * unsafe cast at the call site.
   */
  toStateUpdate<K extends keyof TCustom>(
    update: Pick<TCustom, K>,
  ): Record<string, JsonValue>;

  /** Get full state for query handler */
  getCurrentState(): AgentState<TCustom>;

  /** Check if should return from waitForStateChange */
  shouldReturnFromWait(lastKnownVersion: number): boolean;

  /** Get all tasks */
  getTasks(): WorkflowTask[];
  /** Get a task by ID */
  getTask(id: string): WorkflowTask | undefined;
  /** Add or update a task */
  setTask(task: WorkflowTask): void;
  /** Delete a task by ID */
  deleteTask(id: string): boolean;

  /**
   * Insert or update a browser session by `browserSessionId` (bounded,
   * ring-buffered on the oldest closed entries once the list grows past its
   * limit). Called from the fire-and-forget signal sink wired by
   * `createSubagentHandler`'s `reportBrowserSession` — see
   * `src/lib/subagent/`.
   */
  upsertBrowserSession(entry: AgentBrowserSessionEntry): void;

  /** The tools as the model is sent them, schemas as JSON Schema. */
  getTools(): SerializableToolDefinition[];

  /** Set the tools (converts Zod schemas to JSON Schema for serialization) */
  setTools(newTools: ToolDefinition[]): void;

  /** Set the schema the model's final answer must match; `undefined` clears it. */
  setOutputFormat(schema: z.ZodType | undefined): void;

  /**
   * Snapshot the fields that should survive across workflow runs
   * (tasks, all custom state, the model route and the action log). Safe to
   * pass directly to {@link ThreadOps.saveThreadState}. Rehydrate on the
   * next run with
   * `mergeUpdate({ tasks: new Map(slice.tasks), ...slice.custom } as AgentStateUpdate<TCustom>)`
   * and `actionLog.restore(slice.actionLog)`.
   */
  getPersistedSlice(): PersistedThreadState;

  /**
   * Records a slice loaded from the thread store as what the store holds, so
   * the next {@link preparePersist} sends only what differs from it. `null`
   * for a thread with nothing stored.
   */
  markStored(slice: PersistedThreadState | null): void;

  /**
   * What differs from the stored slice, to pass to
   * {@link ThreadOps.saveThreadState}. Call `commit` once that save
   * succeeded; until then the same differences are sent again.
   * `override.fileNotices` replaces the tracked notices.
   */
  preparePersist(override?: { fileNotices?: FileNoticeRecord[] }): {
    changes: PersistedThreadStateChanges;
    commit(): void;
  };

  /**
   * Forgets what the store holds for the given custom keys (`fileNotices`
   * for the notices), so the next {@link preparePersist} sends them whole.
   */
  forgetStored(keys: string[]): void;

  /**
   * Adds usage this agent spent itself: its own model calls, and tools that
   * call a model directly. A single call's usage is filed under `model`
   * (default `unknown`); usage carrying `byModel` keeps its split.
   */
  updateUsage(usage: TokenUsage, model?: string): void;

  /**
   * Adds a subagent's usage. It counts toward the totals and `byModel`, but
   * not `ownByModel`: the subagent reports it again as its own.
   */
  updateSubagentUsage(usage: TokenUsage): void;

  /** Usage accrued so far, subagents included. */
  getTotalUsage(): SessionUsage;
}
