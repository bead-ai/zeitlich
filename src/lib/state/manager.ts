import { createActionLogStore } from '../action-log/store.ts';
import type { ActionLogPage, ActionLogQueryArgs } from '../action-log/types.ts';
import type { MemoryNoticeRecord } from '../memory/types.ts';
import type { SidecarRecord } from '../sidecar/record.ts';
import { type AgentStream, createAgentStream } from '../stream/agent-stream.ts';
import type { AgentStreamOptions } from '../stream/types.ts';
import type { ThreadLineage } from '../thread/lineage.ts';
import {
  namedRequestPrefixes,
  type RequestPrefixes,
} from '../thread/request-prefix.ts';
import type { ToolDefinition } from '../tool-router/types.ts';
import {
  type AgentBrowserSessionEntry,
  type AgentStatus,
  type BaseAgentState,
  isTerminalStatus,
  type ModelRequestState,
  type ModelRoute,
  type SerializableToolDefinition,
  type SessionUsage,
  type TokenUsage,
  type UsageByModel,
  type WorkflowTask,
} from '../types.ts';
import { addUsageByModel, toSessionUsage, toUsageByModel } from '../usage.ts';
import type { FileNoticeRecord } from '../virtual-fs/changes.ts';
import type {
  FileEntry,
  FileEntryMetadata,
  VirtualFsState,
} from '../virtual-fs/types.ts';
import {
  AGENT_PROGRESS_QUERY,
  AGENT_STATE_QUERY,
  MODEL_REQUEST_STATE_QUERY,
  VIRTUAL_FS_STATE_QUERY,
} from './handler-names.ts';
import { createStoredCopy } from './stored-copy.ts';
import type {
  AgentProgress,
  AgentState,
  AgentStateManager,
  AgentStateUpdate,
  JsonSerializable,
  JsonValue,
  LocalStateSelectors,
  PersistedThreadState,
  StateUpdateResolvers,
} from './types.ts';

import {
  condition,
  defineQuery,
  defineUpdate,
  setHandler,
} from '@temporalio/workflow';
import { z } from 'zod';

/**
 * Fields that live on `AgentState` at runtime but must NOT be persisted into
 * `PersistedThreadState`: each has dedicated storage here and is rebuilt by
 * every run, so one that reaches custom state through an unsafe cast is
 * still kept out of the thread store.
 */
const RESERVED_STATE_KEYS = [
  'status',
  'version',
  'turns',
  'tasks',
  'browserSessions',
  'tools',
  'systemPrompt',
  'outputFormat',
  'fileTree',
  'virtualFsCtx',
] as const;

/**
 * Deep-clones a `JsonSerializable` value via a JSON round-trip. Safe for
 * anything `TCustom` can hold (primitives, arrays, plain objects) — the type
 * constraint on `createAgentStateManager` rules out the cases where this
 * would misbehave (functions, symbols, class instances). Used to snapshot
 * `customState` into the local-state baseline so later mutations of arrays/
 * objects still referenced by `customState` cannot leak into it.
 */
function cloneJson<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

/**
 * Ring-buffer bound for `browserSessions`: once more than this many
 * distinct sessions have been reported, the oldest *closed* sessions are
 * dropped first so a live/connecting session is never
 * evicted out from under an open live view.
 */
const MAX_BROWSER_SESSION_ENTRIES = 50;

export function registerNotStartedAgentState(): void {
  setHandler(defineQuery<null>(AGENT_STATE_QUERY), () => null);
  setHandler(defineQuery<null>(AGENT_PROGRESS_QUERY), () => null);
}

/**
 * Creates an agent state manager for tracking workflow state.
 * Automatically registers Temporal query and update handlers for the agent.
 *
 * @param options.initialState - Optional initial values for base and custom state.
 *   Base state defaults: status="RUNNING", version=0, turns=0, tasks=empty
 * @param options.stateUpdateResolvers - Optional per-key merge strategies for
 *   inbound `stateUpdate`s. See {@link StateUpdateResolvers}.
 *
 * @example
 * ```typescript
 * const stateManager = createAgentStateManager({});
 *
 * // With custom state fields
 * const stateManager = createAgentStateManager({
 *   initialState: { customField: "value" },
 * });
 *
 * // Accumulate instead of replace when a tool or subagent reports findings
 * const stateManager = createAgentStateManager<{ findings: Finding[] }>({
 *   initialState: { findings: [] },
 *   stateUpdateResolvers: {
 *     findings: (current, incoming) => [...(current ?? []), ...incoming],
 *   },
 * });
 *
 * // Distinguish what this run produced from what it inherited (fork/continue)
 * const stateManager = createAgentStateManager<{ findings: Finding[] }>({
 *   initialState: { findings: [] },
 *   stateUpdateResolvers: {
 *     findings: (current, incoming) => [...current, ...incoming],
 *   },
 *   localState: {
 *     findings: (inherited, current) => current.slice(inherited.length),
 *   },
 * });
 * ```
 */
export function createAgentStateManager<
  TCustom extends JsonSerializable<TCustom> = Record<string, never>,
  TFileMeta = FileEntryMetadata,
>({
  initialState,
  stateUpdateResolvers,
  localState,
  stream: streamOptions,
}: {
  initialState?: Partial<
    Omit<BaseAgentState, 'systemPrompt' | 'fileTree' | 'virtualFsCtx'>
  > &
    TCustom;
  stateUpdateResolvers?: StateUpdateResolvers<TCustom>;
  /**
   * Per-key selectors backing {@link AgentStateManager.getLocal} /
   * {@link AgentStateManager.getInherited}. See {@link LocalStateSelectors}.
   */
  localState?: LocalStateSelectors<TCustom>;
  /**
   * Publish this workflow's action log and thread messages live, as Temporal
   * Workflow Streams topics read with `createAgentStreamClient`. Off by
   * default. See {@link AgentStreamOptions}. An {@link AgentStream} already
   * created, such as a streaming workflow's, is published to as it is.
   */
  stream?: true | AgentStreamOptions | AgentStream;
} = {}): AgentStateManager<TCustom, TFileMeta> {
  let status: AgentStatus = initialState?.status ?? 'RUNNING';
  let version = initialState?.version ?? 0;
  let turns = initialState?.turns ?? 0;
  let tools = initialState?.tools ?? [];
  // Totals are derived from the split, so the two can never disagree.
  let usageByModel: UsageByModel = {};
  let ownUsageByModel: UsageByModel = {};
  let systemPrompt: unknown;
  let outputFormat: Record<string, unknown> | undefined;
  let modelRoute: ModelRoute | undefined;
  let fileNotices: FileNoticeRecord[] | undefined;
  let memoryNotices: MemoryNoticeRecord[] | undefined;
  let lineage: ThreadLineage | undefined;
  let sidecar: SidecarRecord | undefined;
  let requestPrefixes: RequestPrefixes | undefined;
  let virtualFs: { fileTree: FileEntry<TFileMeta>[]; ctx: unknown } | undefined;

  const tasks = new Map<string, WorkflowTask>(initialState?.tasks);
  const storedCopy = createStoredCopy();
  const actionLog = createActionLogStore();
  const browserSessions: AgentBrowserSessionEntry[] =
    initialState?.browserSessions ? [...initialState.browserSessions] : [];

  // Restored entries are published too, so a subscriber reading from offset
  // 0 sees the same log `getActionLog` returns.
  const stream =
    streamOptions === undefined
      ? undefined
      : isAgentStream(streamOptions)
        ? streamOptions
        : createAgentStream(streamOptions === true ? {} : streamOptions);
  if (stream) {
    actionLog.onAppend((entry) => stream.publishActionLog(entry));
    actionLog.onRestore((entries) => {
      for (const entry of entries) stream.publishActionLog(entry);
    });
  }

  const {
    status: _status,
    version: _version,
    turns: _turns,
    tasks: _tasks,
    browserSessions: _browserSessions,
    tools: _tools,
    outputFormat: _outputFormat,
    ...custom
  } = initialState ?? {};
  const customState = custom as TCustom;

  // Snapshot of `customState` as of the last `markInherited()` call (or, if
  // that is never called — e.g. a manager used outside a session — as of
  // construction). `getLocal`/`getInherited` only ever read through keys
  // with a `localState` selector, so nothing here needs to track keys
  // without one.
  let baseline: TCustom = cloneJson(customState);

  function buildState(): AgentState<TCustom> {
    // Dedicated storage spreads *after* `customState`, so a stale value that
    // slipped into custom state (only reachable through an unsafe cast — these
    // keys aren't part of `AgentStateUpdate`) can never clobber the real one.
    return {
      status,
      version,
      turns,
      tools,
      ...customState,
      tasks: Array.from(tasks.values()),
      systemPrompt,
      ...(outputFormat && { outputFormat }),
      browserSessions: [...browserSessions],
      ...(virtualFs && {
        fileTree: virtualFs.fileTree,
        virtualFsCtx: virtualFs.ctx,
      }),
    } as unknown as AgentState<TCustom>;
  }

  /**
   * Writes one key of an inbound update, routing it through its configured
   * resolver so the key can fold into what is already there instead of
   * replacing it. Written as a generic so the resolver's `current`/`incoming`
   * stay tied to the same key's value type.
   */
  function applyResolvedKey<K extends keyof TCustom>(
    key: K,
    incoming: TCustom[K],
  ): void {
    const resolve = stateUpdateResolvers?.[key];
    customState[key] = resolve ? resolve(customState[key], incoming) : incoming;
  }

  function persistedSlice(): PersistedThreadState {
    const source = customState as unknown as Record<string, JsonValue>;
    const customFields: Record<string, JsonValue> = {};
    const reserved = new Set<string>(RESERVED_STATE_KEYS);
    for (const [key, value] of Object.entries(source)) {
      if (reserved.has(key)) continue;
      customFields[key] = value;
    }
    // Written only once something was logged, so a thread that never
    // recorded keeps the slice shape it always had.
    const prefixes = namedRequestPrefixes(requestPrefixes, lineage);
    const actionLogEntries = actionLog.list();
    const actionLogDropped = actionLog.dropped();
    return {
      tasks: Array.from(tasks.entries()),
      custom: customFields,
      ...(modelRoute !== undefined && { modelRoute }),
      ...(fileNotices !== undefined && { fileNotices }),
      ...(memoryNotices !== undefined && { memoryNotices }),
      ...(lineage !== undefined && { lineage }),
      ...(sidecar !== undefined && { sidecar }),
      ...(prefixes && { requestPrefixes: prefixes }),
      ...((actionLogEntries.length > 0 || actionLogDropped > 0) && {
        actionLog: { entries: actionLogEntries, dropped: actionLogDropped },
      }),
    };
  }

  const stateQuery = defineQuery<AgentState<TCustom>>(AGENT_STATE_QUERY);
  const stateChangeUpdate = defineUpdate<AgentState<TCustom>, [number]>(
    'waitForAgentStateChange',
  );

  // Registered whether or not the session records, so a poller on a silent
  // session reads an empty page instead of an unknown-query failure.
  const actionLogQuery = defineQuery<
    ActionLogPage,
    [ActionLogQueryArgs | undefined]
  >('getActionLog');

  setHandler(stateQuery, () => buildState());
  setHandler(defineQuery<ModelRequestState>(MODEL_REQUEST_STATE_QUERY), () => ({
    tools,
    systemPrompt,
    ...(outputFormat && { outputFormat }),
  }));
  setHandler(
    defineQuery<VirtualFsState<unknown, TFileMeta> | null>(
      VIRTUAL_FS_STATE_QUERY,
    ),
    () =>
      virtualFs
        ? { fileTree: virtualFs.fileTree, virtualFsCtx: virtualFs.ctx }
        : null,
  );
  setHandler(defineQuery<AgentProgress>(AGENT_PROGRESS_QUERY), () => ({
    status,
    tasks: Array.from(tasks.values()),
  }));
  setHandler(stateChangeUpdate, async (lastKnownVersion: number) => {
    await condition(
      () => version > lastKnownVersion || isTerminalStatus(status),
      '55s',
    );
    return buildState();
  });
  setHandler(actionLogQuery, (args) => ({
    entries: actionLog.list(args?.afterId),
    dropped: actionLog.dropped(),
  }));

  return {
    stateQuery,
    stateChangeUpdate,
    actionLogQuery,
    actionLog,
    stream,

    getStatus(): AgentStatus {
      return status;
    },

    isRunning(): boolean {
      return status === 'RUNNING';
    },

    getSystemPrompt(): unknown {
      return systemPrompt;
    },

    getModelRoute(): ModelRoute | undefined {
      return modelRoute;
    },

    setModelRoute(route: ModelRoute): void {
      modelRoute = route;
    },

    getFileTree(): FileEntry<TFileMeta>[] {
      return virtualFs?.fileTree ?? [];
    },

    setVirtualFs(next: {
      fileTree: FileEntry<TFileMeta>[];
      ctx: unknown;
    }): void {
      virtualFs = next;
      version++;
    },

    getFileNotices(): FileNoticeRecord[] | undefined {
      return fileNotices;
    },

    setFileNotices(records: FileNoticeRecord[]): void {
      fileNotices = records;
    },

    getMemoryNotices(): MemoryNoticeRecord[] | undefined {
      return memoryNotices;
    },

    setMemoryNotices(records: MemoryNoticeRecord[]): void {
      memoryNotices = records;
    },

    getLineage(): ThreadLineage | undefined {
      return lineage;
    },

    setLineage(ledger: ThreadLineage): void {
      lineage = ledger;
    },

    getSidecar(): SidecarRecord | undefined {
      return sidecar;
    },

    setSidecar(record: SidecarRecord): void {
      sidecar = record;
    },

    getRequestPrefixes(): RequestPrefixes | undefined {
      return requestPrefixes;
    },

    setRequestPrefixes(prefixes: RequestPrefixes): void {
      requestPrefixes = prefixes;
    },

    isTerminal(): boolean {
      return isTerminalStatus(status);
    },

    getTurns(): number {
      return turns;
    },

    getVersion(): number {
      return version;
    },

    run(): void {
      status = 'RUNNING';
      version++;
    },

    waitForInput(): void {
      status = 'WAITING_FOR_INPUT';
      version++;
    },

    complete(): void {
      status = 'COMPLETED';
      version++;
    },

    fail(): void {
      status = 'FAILED';
      version++;
    },

    cancel(): void {
      status = 'CANCELLED';
      version++;
    },

    incrementVersion(): void {
      version++;
    },

    incrementTurns(): void {
      turns++;
    },

    get<K extends keyof TCustom>(key: K): TCustom[K] {
      return customState[key];
    },

    set<K extends keyof TCustom>(key: K, value: TCustom[K]): void {
      customState[key] = value;
      version++;
    },

    mergeUpdate(update: AgentStateUpdate<TCustom>): void {
      const { tasks: nextTasks, ...rest } = update;
      if (nextTasks) {
        tasks.clear();
        for (const [id, task] of nextTasks) {
          tasks.set(id, task);
        }
      }
      Object.assign(customState as object, rest);
      version++;
    },

    mergeCustomUpdate(update: Partial<TCustom>): void {
      for (const key of Object.keys(update) as (keyof TCustom)[]) {
        applyResolvedKey(key, update[key] as TCustom[typeof key]);
      }
      version++;
    },

    markInherited(): void {
      baseline = cloneJson(customState);
    },

    getLocal<K extends keyof TCustom>(key: K): TCustom[K] {
      const selector = localState?.[key];
      if (!selector) {
        throw new Error(
          `getLocal("${String(key)}") has no localState selector — pass one to createAgentStateManager's "localState" option`,
        );
      }
      return selector(baseline[key], customState[key]);
    },

    getInherited<K extends keyof TCustom>(key: K): TCustom[K] {
      return baseline[key];
    },

    toStateUpdate<K extends keyof TCustom>(
      update: Pick<TCustom, K>,
    ): Record<string, JsonValue> {
      return update as unknown as Record<string, JsonValue>;
    },

    getCurrentState(): AgentState<TCustom> {
      return buildState();
    },

    shouldReturnFromWait(lastKnownVersion: number): boolean {
      return version > lastKnownVersion || isTerminalStatus(status);
    },

    getTasks(): WorkflowTask[] {
      return Array.from(tasks.values());
    },

    getTask(id: string): WorkflowTask | undefined {
      return tasks.get(id);
    },

    setTask(task: WorkflowTask): void {
      tasks.set(task.id, task);
      version++;
    },

    upsertBrowserSession(entry: AgentBrowserSessionEntry): void {
      const idx = browserSessions.findIndex(
        (s) => s.browserSessionId === entry.browserSessionId,
      );
      if (idx === -1) {
        browserSessions.push(entry);
      } else {
        // Merge rather than replace: the per-tool-call narration path only
        // carries `currentAction`/`status`, and an omitted field must not wipe
        // what the session was registered with (notably `key`, which the live
        // view groups its per-system tabs by).
        browserSessions[idx] = { ...browserSessions[idx], ...entry };
      }
      if (browserSessions.length > MAX_BROWSER_SESSION_ENTRIES) {
        // Drop the oldest *closed* session first so a live/connecting one
        // already being watched is never evicted out from under the viewer.
        const staleIdx = browserSessions.findIndex(
          (s) => s.status === 'closed',
        );
        browserSessions.splice(staleIdx === -1 ? 0 : staleIdx, 1);
      }
      version++;
    },

    setTools(newTools: ToolDefinition[]): void {
      tools = newTools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        schema: z.toJSONSchema(tool.schema),
        strict: tool.strict,
        max_uses: tool.max_uses,
      }));
    },

    getTools(): SerializableToolDefinition[] {
      return tools;
    },

    setOutputFormat(schema: z.ZodType | undefined): void {
      outputFormat = schema ? z.toJSONSchema(schema) : undefined;
    },

    setSystemPrompt(newSystemPrompt: unknown): void {
      systemPrompt = newSystemPrompt;
    },

    deleteTask(id: string): boolean {
      const deleted = tasks.delete(id);
      if (deleted) {
        version++;
      }
      return deleted;
    },

    markStored(slice: PersistedThreadState | null): void {
      storedCopy.record(slice);
    },

    preparePersist(override) {
      return storedCopy.diff(
        {
          ...persistedSlice(),
          ...(override?.fileNotices !== undefined && {
            fileNotices: override.fileNotices,
          }),
        },
        actionLog.maxEntries(),
      );
    },

    forgetStored(keys: string[]): void {
      storedCopy.forget(keys);
    },

    getPersistedSlice: persistedSlice,

    updateUsage(usage: TokenUsage, model?: string): void {
      const split = toUsageByModel(usage, model);
      usageByModel = addUsageByModel(usageByModel, split);
      ownUsageByModel = addUsageByModel(ownUsageByModel, split);
    },

    updateSubagentUsage(usage: TokenUsage): void {
      usageByModel = addUsageByModel(usageByModel, toUsageByModel(usage));
    },

    getTotalUsage(): SessionUsage {
      return toSessionUsage(usageByModel, ownUsageByModel, turns);
    },
  };
}

function isAgentStream(
  options: true | AgentStreamOptions | AgentStream,
): options is AgentStream {
  return typeof options === 'object' && 'stateForContinueAsNew' in options;
}
