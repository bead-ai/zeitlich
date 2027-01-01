import {
  decodeFailure,
  handledTemporalFailure,
  toApplicationDefect,
  toApplicationFailure,
} from '../../errors-temporal/index.ts';
import { classifyThrow, LlmSchemaInvalid } from '../../shared/errors/index.ts';

import { createActionLogEmitter } from '../action-log/emitter.ts';
import type { ActionLogEmit, ActionLogEntry } from '../action-log/types.ts';
import type { AssistantMessageIds } from '../agent-run.ts';
import {
  createBackgroundTools,
  formatBackgroundToolNotification,
} from '../background-tool/background-tool.ts';
import { applyHookErrorPolicy } from '../hooks/error-policy.ts';
import type {
  BrowserInit,
  SandboxInit,
  SubagentBrowserShutdown,
  SubagentSandboxShutdown,
} from '../lifecycle.ts';
import { memoryNotice } from '../memory/notice.ts';
import type { AgentObservabilityContext } from '../observability/context.ts';
import { estimateCost } from '../pricing.ts';
import { runMessage } from '../run-message.ts';
import { capText } from '../run-timeline/entry-text.ts';
import {
  createSandboxCalls,
  SANDBOX_START_AFTER_ORDERED,
  type SandboxCalls,
} from '../sandbox/calls.ts';
import type { SandboxSyncResult } from '../sandbox/sync-types.ts';
import type {
  SandboxCapability,
  SandboxCreateOptions,
  SandboxOps,
  SandboxSnapshot,
} from '../sandbox/types.ts';
import {
  effectiveSidecarGuidance,
  mergeSidecarTurnSettings,
  type SidecarEffort,
  type SidecarTurnSettings,
  sidecarCategoryIds,
  sidecarNoteFields,
} from '../sidecar/guidance.ts';
import {
  SIDECAR_PROMPT_VERSION,
  SUBMIT_ANALYSIS,
  sidecarFinalInstruction,
  sidecarTurnInstruction,
} from '../sidecar/prompt.ts';
import {
  appendSidecarContext,
  appendSidecarEntry,
  DEFAULT_SIDECAR_FINAL_MAX_TOKENS,
  DEFAULT_SIDECAR_MAX_ENTRIES,
  DEFAULT_SIDECAR_MAX_TEXT_CHARS,
  emptySidecarRecord,
  findingsFromNotes,
  normaliseSidecarContexts,
  type SidecarRecord,
  settleFinalReport,
  sidecarContextsFor,
} from '../sidecar/record.ts';
import {
  parseFinalAnalysis,
  parseTurnNote,
  sidecarAnswerText,
} from '../sidecar/schema.ts';
import { thinkingBreakdown } from '../sidecar/thinking.ts';
import {
  SIDECAR_ANALYSIS_TOOL,
  SIDECAR_NOTE_TOOL,
  sidecarAnswer,
} from '../sidecar/tools.ts';
import type { RunAnalysis, SidecarEntry } from '../sidecar/types.ts';
import { buildSkillRegistration } from '../skills/register.ts';
import type { Skill } from '../skills/types.ts';
import { agentMessageUpdateName } from '../state/handler-names.ts';
import type {
  AgentStateManager,
  AgentStateUpdate,
  JsonSerializable,
  JsonValue,
  PersistedThreadState,
} from '../state/types.ts';
import { afterEachCall } from '../stream/after-each-call.ts';
import type { AgentStream } from '../stream/agent-stream.ts';
import type {
  BackgroundSubagentRegistry,
  SettledBackgroundSubagent,
} from '../subagent/background.ts';
import { formatSubagentNotification } from '../subagent/background.ts';
import { buildSubagentRegistration } from '../subagent/register.ts';
import { getShortId } from '../thread/id.ts';
import {
  type AgentExecution,
  emptyLineage,
  forkLineage,
  forkTurnsFrom,
  resolveRunGroup,
  setLineageWriterRange,
  type ThreadLineageWriter,
  updateLineageWriter,
  upsertLineageWriter,
} from '../thread/lineage.ts';
import type { ModelOnly } from '../thread/model-only.ts';
import {
  namedRequestPrefixes,
  type RequestPrefix,
  requestPrefixFingerprint,
} from '../thread/request-prefix.ts';
import { createToolRouter } from '../tool-router/router.ts';
import type { ParsedToolCallUnion, ToolMap } from '../tool-router/types.ts';
import type {
  AgentBrowserSessionEntry,
  SessionExitReason,
  SessionUsage,
  TokenUsage,
  UsageByModel,
  WorkflowTask,
} from '../types.ts';
import {
  addUsageByModel,
  contextTokens,
  sessionTokenUsage,
  sessionUsageSince,
  toSessionUsage,
  toUsageByModel,
} from '../usage.ts';
import type { FileNoticeRecord, FileWrites } from '../virtual-fs/changes.ts';
import { normalizeVirtualPath } from '../virtual-fs/queries.ts';
import type { FileEntry, FileEntryMetadata } from '../virtual-fs/types.ts';
import { exceededBudgetLimit } from './budget.ts';
import {
  createFileChangesTracker,
  type FileChangesTracker,
} from './file-changes.ts';
import { keepNoticesIn } from './notices.ts';
import { outputCorrection, parseFinalOutput } from './output.ts';
import { firstKeyword } from './run-group.ts';
import type {
  MessageDelivery,
  SessionConfig,
  ZeitlichSession,
} from './types.ts';
import { resolveSessionLifecycle } from './types.ts';

import { TemporalFailure } from '@temporalio/common';
import {
  CancellationScope,
  defineUpdate,
  deprecatePatch,
  isCancellation,
  log,
  setHandler,
  upsertSearchAttributes,
  uuid4,
  workflowInfo,
} from '@temporalio/workflow';

// A lazy sandbox may never start, so its session may end without one. A
// `sandbox` typed as any `SandboxInit` names no mode, and keeps the id.
type StartsSandbox<TInit> = SandboxInit extends TInit
  ? true
  : [Extract<TInit, { mode: 'lazy' }>] extends [never]
    ? true
    : boolean;

/**
 * Collects resource file contents from all skills into a flat map
 * keyed by absolute path (location + relative resource path).
 * Returns undefined when no skills carry resource contents.
 */
function collectSkillFiles(
  skills: Skill[],
): Record<string, string> | undefined {
  let files: Record<string, string> | undefined;
  for (const skill of skills) {
    if (!skill.resourceContents || !skill.location) continue;
    for (const [relPath, content] of Object.entries(skill.resourceContents)) {
      files ??= {};
      files[`${skill.location}/${relPath}`] = content;
    }
  }
  return files;
}

/**
 * Creates an agent session that manages the agent loop: LLM invocation,
 * tool routing, subagent coordination, and lifecycle hooks.
 *
 * When `sandboxOps` is provided the returned session result is guaranteed to
 * include `sandboxId: string`, unless the sandbox may start lazily, when it
 * holds one only if a call started it. Without it, `sandboxId` is `undefined`.
 *
 * @param config - Session and agent configuration (merged `SessionConfig` and `AgentConfig`)
 * @returns A session object with `runSession()` to start the agent loop
 *
 * @example
 * ```typescript
 * import { createSession, createAgentStateManager, defineTool, bashTool } from 'zeitlich/workflow';
 * import { proxyGoogleGenAiThreadOps } from 'zeitlich/adapters/thread/google-genai/workflow';
 *
 * const session = await createSession({
 *   agentName: "my-agent",
 *   maxTurns: 20,
 *   thread: { mode: "new" },
 *   threadOps: proxyGoogleGenAiThreadOps(),
 *   runAgent: runAgentActivity,
 *   systemPrompt: "You are a helpful assistant.",
 *   buildContextMessage: () => [{ type: "text", text: prompt }],
 *   subagents: [researcherSubagent],
 *   tools: {
 *     Bash: defineTool({ ...bashTool, handler: bashHandlerActivity }),
 *   },
 * });
 *
 * const { finalMessage, exitReason } = await session.runSession({ stateManager });
 * ```
 */
export async function createSession<
  T extends ToolMap,
  M = unknown,
  TContent = string,
  TInit extends SandboxInit | undefined = undefined,
  TShutdown extends SubagentSandboxShutdown | undefined = undefined,
  TCtx = unknown,
  TMeta = FileEntryMetadata,
>(
  config: SessionConfig<T, M, TContent, TInit, TShutdown, TCtx, TMeta> & {
    sandboxOps: NonNullable<
      SessionConfig<T, M, TContent, TInit, TShutdown, TCtx, TMeta>['sandboxOps']
    >;
  },
): Promise<ZeitlichSession<M, StartsSandbox<TInit>, TContent>>;
export async function createSession<
  T extends ToolMap,
  M = unknown,
  TContent = string,
  TInit extends SandboxInit | undefined = undefined,
  TShutdown extends SubagentSandboxShutdown | undefined = undefined,
  TCtx = unknown,
  TMeta = FileEntryMetadata,
>(
  config: SessionConfig<T, M, TContent, TInit, TShutdown, TCtx, TMeta>,
): Promise<ZeitlichSession<M, false, TContent>>;
// Implementation. The overloads above narrow the public contract per
// `SessionRequiredCaps<TInit, TShutdown>`. The impl signature uses the
// `never` cap floor — the structurally-narrowest shape that every
// adapter (including Daytona/Bedrock) satisfies — so each overload's
// possibly-narrow `sandboxOps` is assignable here. Gated method calls
// inside the body go through `wideOps()` below, which casts the
// narrow-typed binding to the wide shape. This is structurally safe:
// the runtime gates each gated call on `sandboxMode === …` /
// `resolvedShutdown === …`, and the type system has already ruled out
// any (mode, shutdown, adapter) cell that would invoke a missing
// method.
export async function createSession<
  T extends ToolMap,
  M = unknown,
  TContent = string,
>(
  config: Omit<
    SessionConfig<T, M, TContent, SandboxInit | undefined, undefined>,
    'sandboxOps'
  > & {
    sandboxOps?: SandboxOps<SandboxCreateOptions, unknown, never>;
  },
): Promise<ZeitlichSession<M, boolean, TContent>> {
  // Read from Temporal history on replay. Worker replacement must not relabel
  // an existing session as if it began on the new release.
  const observability: AgentObservabilityContext = {
    sessionRelease: workflowInfo().currentBuildId ?? 'unknown',
    ...(config.revision && { revision: true }),
    ...(config.agentKind !== undefined && { agentKind: config.agentKind }),
  };
  const {
    agentName,
    maxTurns = 50,
    turnsPerMessage = 0,
    pricing,
    outputSchema,
    outputRetries = 2,
    budget,
    metadata = {},
    modelSettings,
    runAgent,
    threadOps,
    buildContextMessage: contentContextMessage,
    contextMessage,
    systemPrompt: configSystemPrompt,
    subagents,
    subagentBackground = false,
    buildSubagentNotification,
    forkDepths,
    skills,
    tools = {} as T,
    processToolsInParallel = true,
    hooks: configHooks = {},
    onHookError,
    appendSystemPrompt = true,
    threadKey,
    sandboxOps,
    thread: threadInit,
    sandbox: sandboxInit,
    sandboxShutdown,
    onSandboxReady,
    onFirstModelResponse,
    browserOps,
    browser: browserInit,
    browserShutdown,
    onBrowserReady,
    onBrowserClose,
    onSessionExit,
    threadRegistry,
    virtualFs: virtualFsConfig,
    memory: memoryConfig,
    actionLog: actionLogConfig,
    actionLogRelay,
    sidecar,
    sidecarGuidance: configSidecarGuidance,
  } = config;
  if (budget?.maxCostUsd !== undefined && !pricing) {
    throw toApplicationDefect(
      new Error(
        'A session budget with maxCostUsd needs pricing to count cost.',
      ),
    );
  }
  const hooks = onHookError
    ? applyHookErrorPolicy(configHooks, onHookError, (error, hook) =>
        log.warn('hook failed; ignored by onHookError', {
          agentName,
          hook,
          ...handledTemporalFailure('session.hook_ignored', error),
        }),
      )
    : configHooks;
  const sidecarGuidance = effectiveSidecarGuidance(configSidecarGuidance);
  // Only an agent with categories of its own changes the sidecar's tools.
  const sidecarCategories = sidecarGuidance?.categories
    ? sidecarCategoryIds(sidecarGuidance)
    : undefined;
  const sidecarFields = sidecarNoteFields(sidecarGuidance);

  /**
   * The narrow-typed `sandboxOps` binding cast to its wide
   * (`SandboxCapability`) form. The overload signatures +
   * `SessionRequiredCaps` SSOT have already ruled out `(sandbox.mode,
   * sandboxShutdown, adapter)` combinations where a referenced method
   * would be missing on the proxy, and each gated call site below is
   * guarded by an `if (sandboxOps)` / `sandboxOps &&` runtime check,
   * so the cast is structurally safe. `wideOps` returns the wide-cap
   * shape; callers use it after their own runtime guard establishes
   * that `sandboxOps` is defined.
   */
  type WideSandboxOps = SandboxOps<
    SandboxCreateOptions,
    unknown,
    SandboxCapability
  >;
  const wideOps = (): WideSandboxOps => sandboxOps as unknown as WideSandboxOps;
  // The session's outcome does not depend on the sandbox, so a destroy that
  // fails is logged and not thrown.
  const destroyOwnedSandbox = async (ownedSandboxId: string): Promise<void> => {
    try {
      await sandboxOps?.destroySandbox(ownedSandboxId);
    } catch (destroyError) {
      log.warn('failed to destroy the session sandbox', {
        agentName,
        threadId,
        sandboxId: ownedSandboxId,
        ...handledTemporalFailure('session.sandbox_destroy', destroyError),
      });
    }
  };
  // The sandbox the exit block would destroy, for as long as setup runs ahead
  // of that block.
  let sandboxInSetup: string | undefined;

  if (
    (contentContextMessage === undefined) ===
    (contextMessage === undefined)
  ) {
    throw toApplicationDefect(
      new Error(
        'createSession takes exactly one of buildContextMessage and contextMessage',
      ),
    );
  }
  // SessionConfig only allows contextMessage when string is valid content.
  const buildContextMessage = (contextMessage ?? contentContextMessage) as () =>
    | TContent
    | Promise<TContent>;
  const threadMode = threadInit?.mode ?? 'new';
  const newThreadId = threadRegistry?.newThreadId ?? (() => getShortId());
  let threadId: string;
  let sourceThreadId: string | undefined;

  switch (threadMode) {
    case 'new':
      threadId =
        threadInit?.mode === 'new' && threadInit.threadId
          ? threadInit.threadId
          : newThreadId();
      break;
    case 'continue':
      threadId = (threadInit as { mode: 'continue'; threadId: string })
        .threadId;
      break;
    case 'fork':
      sourceThreadId = (threadInit as { mode: 'fork'; threadId: string })
        .threadId;
      threadId =
        (threadInit as { mode: 'fork'; forkThreadId?: string }).forkThreadId ??
        newThreadId();
      break;
  }

  const {
    initializeThread,
    forkThread,
    truncateThread,
    discardMessage,
    loadThreadState,
    saveThreadState,
    hydrateThread,
    flushThread,
  } = threadOps;

  // Pointed by `runSession` at the state manager's stream, when it has one.
  // Each append is published once its activity completes, so a reader never
  // sees a message the thread store does not hold.
  let threadStream: AgentStream | undefined;
  const appendHumanMessage = afterEachCall(
    threadOps.appendHumanMessage,
    ([messageThreadId, messageId, content, , options]) =>
      threadStream?.publishThreadMessage({
        threadId: messageThreadId,
        messageId,
        role: 'human',
        content,
        ...(options?.prefix && { prefix: options.prefix }),
        ...(options?.modelOnly && { modelOnly: options.modelOnly }),
        ...(options?.createdAt && { createdAt: options.createdAt }),
      }),
    ([messageThreadId, messageId, content, messageThreadKey, options]) => [
      messageThreadId,
      messageId,
      content,
      messageThreadKey,
      { ...options, createdAt: options?.createdAt ?? new Date().toISOString() },
    ],
  );
  const appendSystemMessage = afterEachCall(
    threadOps.appendSystemMessage,
    ([messageThreadId, messageId, content, , options]) =>
      threadStream?.publishThreadMessage({
        threadId: messageThreadId,
        messageId,
        role: 'system',
        content,
        ...(options?.createdAt && { createdAt: options.createdAt }),
      }),
    ([messageThreadId, messageId, content, messageThreadKey, options]) => [
      messageThreadId,
      messageId,
      content,
      messageThreadKey,
      { ...options, createdAt: options?.createdAt ?? new Date().toISOString() },
    ],
  );
  const appendAgentMessage = afterEachCall(
    threadOps.appendAgentMessage,
    ([messageThreadId, messageId, message, , options]) =>
      threadStream?.publishThreadMessage({
        threadId: messageThreadId,
        messageId,
        role: 'assistant',
        content: message,
        ...(options?.createdAt && { createdAt: options.createdAt }),
      }),
    ([messageThreadId, messageId, message, messageThreadKey, options]) => [
      messageThreadId,
      messageId,
      message,
      messageThreadKey,
      { ...options, createdAt: options?.createdAt ?? new Date().toISOString() },
    ],
  );
  const appendToolResult = afterEachCall(
    threadOps.appendToolResult,
    ([messageId, result]) =>
      threadStream?.publishThreadMessage({
        threadId: result.threadId,
        messageId,
        role: 'tool',
        content: result.content,
        toolCallId: result.toolCallId,
        toolName: result.toolName,
        ...(result.prefix && { prefix: result.prefix }),
        ...(result.createdAt && { createdAt: result.createdAt }),
      }),
    ([messageId, result]) => [
      messageId,
      { ...result, createdAt: result.createdAt ?? new Date().toISOString() },
    ],
  );

  // Messages from `sendMessage`, in the order they were sent, until a turn
  // delivers them. Taken from creation until the agent loop ends.
  const inbox: {
    message: TContent;
    delivery: MessageDelivery;
    ownTurns: boolean;
    modelOnly?: ModelOnly;
  }[] = [];
  let acceptingMessages = true;
  // `maxTurns`, plus `turnsPerMessage` for every message taken.
  let turnLimit = maxTurns;
  // Set while a model call runs: cancels it for a message sent to interrupt.
  let interruptModelCall: (() => void) | undefined;
  let stopped = false;
  let firstModelResponseTold = false;
  let parkSession: (() => void) | undefined;
  // From an answer ending with messages waiting until the next turn has
  // delivered them: that turn delivers the queued ones too, and a stop in
  // between has no answer to stop.
  let answerFinished = false;

  const plugins: ToolMap[string][] = [];
  const occupiedToolNames = new Set(Object.values(tools).map((t) => t.name));
  const registerPlugin = (plugin: ToolMap[string]): void => {
    if (occupiedToolNames.has(plugin.name)) {
      throw new Error(
        `Tool name "${plugin.name}" collides with an existing session tool`,
      );
    }
    occupiedToolNames.add(plugin.name);
    plugins.push(plugin);
  };
  let destroySubagentSandboxes: (() => Promise<void>) | undefined;
  let cleanupSubagentSnapshots: (() => Promise<void>) | undefined;
  let destroySubagentBrowsers: (() => Promise<void>) | undefined;
  let backgroundSubagents: BackgroundSubagentRegistry | undefined;
  let cancelBackgroundSubagents: (() => void) | undefined;

  // The tool router and subagent signal handlers are created before
  // `stateManager` exists — it's only passed later to `runSession`. Bridge
  // them with mutable sinks that `runSession` points at the real manager.
  let stateUpdateSink:
    | ((update: Record<string, JsonValue>) => void)
    | undefined;
  let browserSessionSink:
    | ((entry: AgentBrowserSessionEntry) => void)
    | undefined;
  let taskSink: ((task: WorkflowTask) => void) | undefined;
  let usageSink: ((usage: TokenUsage) => void) | undefined;
  let fileTreeSink: ((fileTree: FileEntry[]) => void) | undefined;
  const fileChangesConfig = virtualFsConfig?.fileChanges;
  // Set by `runSession` once `loadThreadState` names the thread's adapter.
  let loadedThreadAdapter: string | undefined;
  // Set by `runSession` when file changes are on for this execution.
  let fileChanges: FileChangesTracker | undefined;
  const takeFileChangeNotice = fileChangesConfig
    ? (messageId: string): string | undefined =>
        fileChanges?.takeNotice(messageId)
    : undefined;
  const notifyFileChanges = fileChangesConfig
    ? (): void => fileChanges?.arm()
    : undefined;
  const learnFileWrites = fileChangesConfig
    ? (writes: FileWrites, messageId: string | undefined): void =>
        fileChanges?.learn(writes, messageId)
    : undefined;
  // Action log: all three stay unset for a session without `actionLog`, so
  // every emit site below is a no-op that builds nothing.
  let actionLogEmit: ActionLogEmit | undefined;
  let actionLogAppend:
    | ((entries: readonly ActionLogEntry[], dropped: number) => void)
    | undefined;
  let actionLogPath: string[] = [];
  // The named subagent tools: the subagent handler records those as
  // `subagent.*`, so the router must not also record them as `tool.*`.
  const subagentToolNames = new Set<string>();

  // Skill resources exist only in workflow state, so every resolve of the
  // tree, at start and on refresh, carries them as inline entries.
  const skillFiles = skills ? collectSkillFiles(skills) : undefined;
  // A sandbox this session creates gets them as files too.
  const seededCreateOptions = skillFiles
    ? { initialFiles: skillFiles }
    : undefined;
  // Fixed, not per session: a fresh mtime would make every refresh, and
  // every continued or forked thread, report each skill file as modified.
  // A changed skill still shows through its size.
  const skillFilesMtime = new Date(0).toISOString();
  const resolveSessionFileTree = async (
    virtualFs: NonNullable<typeof virtualFsConfig>,
  ): Promise<FileEntry[]> => {
    const result = await virtualFs.ops.resolveFileTree(virtualFs.ctx);
    if (!skillFiles) return result.fileTree;
    // A tree has one entry per path, and a skill resource keeps its path.
    const skillPaths = new Set(
      Object.keys(skillFiles).map(normalizeVirtualPath),
    );
    return [
      ...Object.entries(skillFiles).map(([path, content]) => ({
        id: `skill:${path}`,
        path,
        size: content.length,
        mtime: skillFilesMtime,
        metadata: {},
        inlineContent: content,
      })),
      ...result.fileTree.filter(
        (entry) => !skillPaths.has(normalizeVirtualPath(entry.path)),
      ),
    ];
  };
  // Run for tools and subagents that set `refreshFileTree`. Refreshes run one
  // at a time, so a slower, older resolve can never land over a newer one.
  // A failed refresh leaves the tree as it was: the call it follows has
  // settled, and its failure and completion hooks must still run.
  let refreshQueue: Promise<void> = Promise.resolve();
  const refreshFileTree = virtualFsConfig
    ? (): Promise<void> => {
        const run = refreshQueue.then(async () => {
          try {
            fileTreeSink?.(await resolveSessionFileTree(virtualFsConfig));
          } catch (err) {
            if (isCancellation(err)) throw err;
            log.warn('file tree refresh failed; keeping the previous tree', {
              agentName,
              ...handledTemporalFailure('session.refresh_file_tree', err),
            });
          }
        });
        // Only a cancellation rejects; it must not stall later refreshes.
        refreshQueue = run.catch(() => undefined);
        return run;
      }
    : undefined;
  if (
    !refreshFileTree &&
    (Object.values(tools).some((tool) => tool.refreshFileTree) ||
      subagents?.some((subagent) => subagent.refreshFileTree))
  ) {
    log.warn(
      'refreshFileTree is set on a tool or subagent but this session has no virtualFs, so there is no file tree to refresh',
      { agentName },
    );
  }

  if (subagents) {
    const result = buildSubagentRegistration(subagents, {
      recordAction: (draft, ctx, item) => actionLogEmit?.(draft, ctx, item),
      appendAction: (entries, dropped) => actionLogAppend?.(entries, dropped),
      getAgentPath: () => (actionLogEmit ? actionLogPath : undefined),
      reportBrowserSession: (entry) => browserSessionSink?.(entry),
      reportTask: (task) => taskSink?.(task),
      reportUsage: (usage) => usageSink?.(usage),
      isStopped: () => stopped,
      applyStateUpdate: (update) => stateUpdateSink?.(update),
      ...(refreshFileTree && { refreshFileTree }),
      ...(notifyFileChanges && { notifyFileChanges }),
      background: subagentBackground,
      ...(forkDepths !== undefined && { forkDepths }),
    });
    if (result) {
      for (const plugin of result.toolRegistrations) {
        registerPlugin(plugin);
        subagentToolNames.add(plugin.name);
      }
      if (result.waitToolRegistration) {
        registerPlugin(result.waitToolRegistration);
      }
      destroySubagentSandboxes = result.destroySubagentSandboxes;
      cleanupSubagentSnapshots = result.cleanupSubagentSnapshots;
      destroySubagentBrowsers = result.destroySubagentBrowsers;
      backgroundSubagents = result.backgroundSubagents;
      cancelBackgroundSubagents = result.cancelBackgroundSubagents;
    }
  } else if (subagentBackground) {
    log.warn(
      'subagentBackground is set but the session has no subagents — nothing can be launched in the background',
      { agentName },
    );
  }
  const backgroundTools = createBackgroundTools();
  const backgroundPending = (): boolean =>
    (backgroundSubagents?.hasPending() ?? false) ||
    backgroundTools.hasPending();
  const backgroundPendingIds = (): string[] => [
    ...(backgroundSubagents?.pendingIds() ?? []),
    ...backgroundTools.pendingIds(),
  ];
  const awaitBackground = async (): Promise<void> => {
    await Promise.all([
      backgroundSubagents?.awaitPending(),
      backgroundTools.awaitPending(),
    ]);
  };
  if (skills) {
    const reg = buildSkillRegistration(skills);
    if (reg) registerPlugin(reg);
  }

  const toolRouter = createToolRouter({
    tools,
    appendToolResult,
    // Saved inside the tool's own activity, so the workflow may hold only a
    // placeholder: published without content, for readers to read the store.
    onResultSaved: ({ threadId: savedThreadId, ...saved }) =>
      threadStream?.publishThreadMessage({
        threadId: savedThreadId,
        role: 'tool',
        ...saved,
      }),
    threadId,
    threadKey,
    hooks,
    plugins,
    parallel: processToolsInParallel,
    isStopped: () => stopped,
    applyStateUpdate: (update) => stateUpdateSink?.(update),
    ...(refreshFileTree && { refreshFileTree }),
    ...(takeFileChangeNotice && { takeFileChangeNotice }),
    ...(learnFileWrites && { learnFileWrites }),
    ...(notifyFileChanges && { notifyFileChanges }),
    ...(forkDepths !== undefined && { forkDepths }),
    threadAdapter: () => loadedThreadAdapter,
    launchBackground: backgroundTools.launch,
    ...(actionLogConfig && {
      actionLog: {
        emit: (draft, ctx, item) => actionLogEmit?.(draft, ctx, item),
        skipTools: subagentToolNames,
      },
    }),
  });

  const callSessionEnd = async (
    exitReason: SessionExitReason,
    turns: number,
    usage: TokenUsage,
    ownUsageByModel: UsageByModel,
    finalContextTokens: number | undefined,
  ): Promise<void> => {
    if (hooks.onSessionEnd) {
      await hooks.onSessionEnd({
        observability,
        threadId,
        agentName,
        exitReason,
        turns,
        maxTurns,
        usage,
        ownUsageByModel,
        ...(finalContextTokens !== undefined && {
          contextTokens: finalContextTokens,
        }),
        metadata,
      });
    }
  };

  const session: ZeitlichSession<M, boolean, TContent> = {
    notifyFileChanges: (): void => notifyFileChanges?.(),
    sendMessage: (
      message,
      { delivery = 'queue', ownTurns = true, modelOnly } = {},
    ): boolean => {
      if (!acceptingMessages) return false;
      inbox.push({ message, delivery, ownTurns, modelOnly });
      if (ownTurns) turnLimit += turnsPerMessage;
      if (delivery === 'interrupt') interruptModelCall?.();
      return true;
    },
    pendingMessages: (): number => inbox.length,
    isStopped: (): boolean => stopped,
    stop: ({ cancelBackground = false } = {}): boolean => {
      if (stopped) return true;
      if (!acceptingMessages || answerFinished) return false;
      stopped = true;
      if (cancelBackground) {
        cancelBackgroundSubagents?.();
        backgroundTools.cancel();
      }
      parkSession?.();
      interruptModelCall?.();
      return true;
    },
    runSession: async <TState extends JsonSerializable<TState>>({
      stateManager,
    }: {
      stateManager: AgentStateManager<TState, unknown>;
    }) => {
      parkSession = () => stateManager.waitForInput();
      if (stopped) parkSession();
      stateUpdateSink = (update) =>
        stateManager.mergeCustomUpdate(update as unknown as Partial<TState>);
      threadStream = stateManager.stream;
      browserSessionSink = (entry) => stateManager.upsertBrowserSession(entry);
      taskSink = (task) => stateManager.setTask(task);
      usageSink = (usage) => stateManager.updateSubagentUsage(usage);
      fileTreeSink = (fileTree) =>
        stateManager.setVirtualFs({ fileTree, ctx: virtualFsConfig?.ctx });
      if (fileChangesConfig) {
        fileChanges = createFileChangesTracker(fileChangesConfig, {
          // Written by this session from `virtualFs.ops`, so typed by its resolver.
          getFileTree: () => stateManager.getFileTree() as FileEntry[],
          getNotices: () => stateManager.getFileNotices(),
          setNotices: (records) => stateManager.setFileNotices(records),
        });
      }
      // The id is drawn before `content` is built, so a notice can be keyed
      // to the message it rides on.
      const appendHumanMessageWithNotice = async (
        content: () => TContent | Promise<TContent>,
        {
          notice = (messageId) => fileChanges?.takeNotice(messageId),
          modelOnly,
        }: {
          notice?: (messageId: string) => string | undefined;
          modelOnly?: ModelOnly;
        } = {},
      ): Promise<void> => {
        const messageId = uuid4();
        const prefix = notice(messageId);
        const options = {
          ...(prefix && { prefix }),
          ...(modelOnly && { modelOnly }),
        };
        await appendHumanMessage(
          threadId,
          messageId,
          await content(),
          threadKey,
          ...(Object.keys(options).length > 0 ? [options] : []),
        );
      };
      const appendSessionMessage = (
        content: () => TContent | Promise<TContent>,
      ): Promise<void> =>
        appendHumanMessageWithNotice(content, { modelOnly: true });

      // Ancestry is computed even when this session records nothing: a
      // silent parent's child still needs its own path to start from.
      const { workflowId } = workflowInfo();
      actionLogPath = [...(actionLogRelay?.parentPath ?? []), workflowId];
      if (actionLogConfig) {
        stateManager.actionLog.enable({
          agent: { name: agentName, workflowId, path: actionLogPath },
          ...(actionLogConfig.maxEntries !== undefined && {
            maxEntries: actionLogConfig.maxEntries,
          }),
        });
        actionLogEmit = createActionLogEmitter({
          session: actionLogConfig,
          record: (draft) => stateManager.actionLog.record(draft),
        });
        actionLogAppend = (entries, dropped) => {
          for (const entry of entries) stateManager.actionLog.append(entry);
          stateManager.actionLog.markDropped(dropped);
        };
        // Every write — own, relayed from a grandchild, or noted — goes up
        // the same way, which is what makes attribution survive any depth;
        // so does a grandchild's eviction count.
        if (actionLogRelay && actionLogRelay.mode !== 'none') {
          stateManager.actionLog.onAppend((entry) =>
            actionLogRelay.push(entry),
          );
          stateManager.actionLog.onDropped((count) =>
            actionLogRelay.markDropped(count),
          );
        }
      }

      // A message from outside the session, through the update below or
      // through `sendMessage`.
      const appendIncomingMessage = async (
        message: TContent,
        modelOnly?: ModelOnly,
      ): Promise<void> => {
        if (hooks.onPreHumanMessageAppend) {
          await hooks.onPreHumanMessageAppend({
            message,
            threadId,
          });
        }
        await appendHumanMessageWithNotice(() => message, { modelOnly });
        if (actionLogEmit) {
          actionLogEmit(
            { kind: 'human.message' },
            { kind: 'human.message', message },
          );
        }
        if (hooks.onPostHumanMessageAppend) {
          await hooks.onPostHumanMessageAppend({
            message,
            threadId,
          });
        }
      };

      setHandler(
        defineUpdate<unknown, [TContent]>(agentMessageUpdateName(agentName)),
        async (message: TContent) => {
          await appendIncomingMessage(message);
          stateManager.run();
        },
      );

      /**
       * Delivers what is due from the inbox: messages sent to interrupt, and
       * once the answer before them is finished, queued ones. Loops because a
       * message can arrive while another is being appended.
       */
      const deliverDueMessages = async (): Promise<void> => {
        for (;;) {
          const due: (typeof inbox)[number][] = [];
          for (let i = 0; i < inbox.length; ) {
            const entry = inbox[i];
            if (answerFinished || entry.delivery === 'interrupt') {
              due.push(entry);
              inbox.splice(i, 1);
            } else {
              i += 1;
            }
          }
          if (due.length === 0) return;
          for (const { message, modelOnly } of due) {
            await appendIncomingMessage(message, modelOnly);
          }
        }
      };

      // Before the sandbox and browser exist: a failed registration leaves
      // nothing for the session's shutdown policy to clean up.
      if (threadRegistry) {
        await threadRegistry.onThreadOpen({
          threadId,
          threadMode,
          ...(sourceThreadId && { sourceThreadId }),
        });
      }

      // Resolved here so the dispatch below and the type-level
      // `SessionRequiredCaps` cannot disagree on the defaults.
      const lifecycle = resolveSessionLifecycle(sandboxInit, sandboxShutdown);
      const sandboxMode: SandboxInit['mode'] | undefined = lifecycle.mode;
      const resolvedShutdown: SubagentSandboxShutdown = lifecycle.shutdown;
      let sandboxId: string | undefined;
      let sandboxOwned = false;
      let baseSnapshot: SandboxSnapshot | undefined;
      let exitSnapshot: SandboxSnapshot | undefined;
      let freshlyCreated = false;
      let skillFilesSeeded = false;
      let lazyStart: (() => Promise<string | undefined>) | undefined;

      if (sandboxMode === 'inherit') {
        const inheritInit = sandboxInit as {
          mode: 'inherit';
          sandboxId: string;
        };
        sandboxId = inheritInit.sandboxId;
        if (!sandboxOps) {
          throw toApplicationDefect(
            new Error(
              'sandboxId provided but no sandboxOps — cannot manage sandbox lifecycle',
            ),
          );
        }
      } else if (sandboxMode === 'continue') {
        if (!sandboxOps) {
          throw toApplicationDefect(
            new Error('No sandboxOps provided — cannot continue sandbox'),
          );
        }
        sandboxId = (sandboxInit as { mode: 'continue'; sandboxId: string })
          .sandboxId;
        if (resolvedShutdown === 'pause-until-parent-close') {
          await wideOps().resumeSandbox(sandboxId);
        }
        sandboxOwned = true;
      } else if (sandboxMode === 'fork') {
        if (!sandboxOps) {
          throw toApplicationDefect(
            new Error('No sandboxOps provided — cannot fork sandbox'),
          );
        }
        const forkInit = sandboxInit as {
          mode: 'fork';
          sandboxId: string;
          options?: SandboxCreateOptions;
        };
        sandboxId = await wideOps().forkSandbox(
          forkInit.sandboxId,
          forkInit.options,
        );
        sandboxOwned = true;
      } else if (sandboxMode === 'from-snapshot') {
        if (!sandboxOps) {
          throw toApplicationDefect(
            new Error('No sandboxOps provided — cannot restore sandbox'),
          );
        }
        const restoreInit = sandboxInit as {
          mode: 'from-snapshot';
          snapshot: SandboxSnapshot;
          options?: SandboxCreateOptions;
        };
        sandboxId = await wideOps().restoreSandbox(
          restoreInit.snapshot,
          restoreInit.options,
        );
        sandboxOwned = true;
      } else if (sandboxMode === 'lazy') {
        if (!sandboxOps) {
          throw toApplicationDefect(
            new Error('No sandboxOps provided — cannot start a lazy sandbox'),
          );
        }
        const { ctx } = sandboxInit as { mode: 'lazy'; ctx?: unknown };
        lazyStart = async () => {
          try {
            const result = await sandboxOps.createSandbox(
              seededCreateOptions,
              ctx,
            );
            if (result) skillFilesSeeded = true;
            if (!result) return undefined;
            sandboxId = result.sandboxId;
            sandboxOwned = true;
            onSandboxReady?.({ sandboxId: result.sandboxId });
            return result.sandboxId;
          } catch (error) {
            if (isCancellation(error)) throw error;
            // The agent goes on without it; a later call tries again.
            log.warn('the lazy sandbox could not be started', {
              agentName,
              threadId,
              ...handledTemporalFailure('session.lazy_sandbox_start', error),
            });
            return undefined;
          }
        };
      } else if (sandboxOps) {
        const ctx = (sandboxInit as { mode: 'new'; ctx?: unknown } | undefined)
          ?.ctx;
        const result = await sandboxOps.createSandbox(seededCreateOptions, ctx);
        if (result) {
          skillFilesSeeded = true;
          sandboxId = result.sandboxId;
          sandboxOwned = true;
          freshlyCreated = true;
        }
      }
      deprecatePatch(SANDBOX_START_AFTER_ORDERED);
      const sandboxCalls: SandboxCalls = createSandboxCalls(lazyStart);

      if (
        sandboxId &&
        sandboxOwned &&
        (resolvedShutdown === 'destroy' || resolvedShutdown === 'snapshot')
      ) {
        sandboxInSetup = sandboxId;
      }

      // Capture a base snapshot right after createSandbox returns (provider
      // create plus onPostCreate hooks) so future runs can skip that bootstrap.
      if (
        sandboxId &&
        sandboxOwned &&
        freshlyCreated &&
        resolvedShutdown === 'snapshot' &&
        sandboxOps
      ) {
        baseSnapshot = await wideOps().snapshotSandbox(sandboxId);
      }

      if (sandboxId && sandboxOwned && onSandboxReady) {
        onSandboxReady({
          sandboxId,
          ...(baseSnapshot && { baseSnapshot }),
        });
      }

      // Independent of (and composable with) the sandbox above. Browser
      // providers are minimal-cap, so there is no SSOT/capability machinery:
      // the only gated decision is whether this session owns the session and
      // therefore tears it down on exit.
      const browserMode: BrowserInit['mode'] = browserInit?.mode ?? 'new';
      const resolvedBrowserShutdown: SubagentBrowserShutdown =
        browserShutdown ?? 'destroy';
      let browserSessionId: string | undefined;
      let browserOwned = false;
      let browserFreshlyCreated = false;

      const createFreshBrowser = async (): Promise<void> => {
        const ctx = (browserInit as { mode: 'new'; ctx?: unknown } | undefined)
          ?.ctx;
        const result = await browserOps?.createBrowser(undefined, ctx);
        if (result) {
          browserSessionId = result.browserSessionId;
          browserOwned = true;
          browserFreshlyCreated = true;
        }
      };

      if (browserMode === 'inherit') {
        browserSessionId = (
          browserInit as { mode: 'inherit'; browserSessionId: string }
        ).browserSessionId;
      } else if (browserMode === 'continue') {
        if (!browserOps) {
          throw toApplicationDefect(
            new Error(
              'No browserOps provided — cannot continue browser session',
            ),
          );
        }
        const continueId = (
          browserInit as { mode: 'continue'; browserSessionId: string }
        ).browserSessionId;
        // A "continue" session can be far longer-lived than a single
        // subagent call (`init: "once-per-key"`), so the stored id may
        // point at a session the provider has since reclaimed (idle
        // timeout, operator stop). Verify before reusing and transparently
        // fall back to a fresh session — the caller's `onBrowserReady`
        // still fires (with `freshlyCreated: true`) so it can update
        // whatever it keyed the old id under.
        const alive = await browserOps.isBrowserAlive(continueId);
        if (alive) {
          browserSessionId = continueId;
          browserOwned = true;
        } else {
          log.warn('continued browser session no longer alive, recreating', {
            agentName,
            browserSessionId: continueId,
          });
          await createFreshBrowser();
        }
      } else if (browserOps) {
        await createFreshBrowser();
      }

      if (browserSessionId && onBrowserReady) {
        await onBrowserReady({
          browserSessionId,
          freshlyCreated: browserFreshlyCreated,
        });
      }

      const sessionStartMs = Date.now();
      // The manager may have served an earlier session, whose usage is not
      // this one's to report.
      const usageAtStart = stateManager.getTotalUsage();
      // The thread only grows between calls (a rewind removes no more than the
      // turn that asked for it), so the last call's prompt is its length.
      let lastContextTokens: number | undefined;
      const getSessionUsage = (): SessionUsage => {
        const usage = sessionUsageSince(
          stateManager.getTotalUsage(),
          usageAtStart,
        );
        const cost = pricing && estimateCost(usage.byModel, pricing);
        return {
          ...usage,
          ...(lastContextTokens !== undefined && {
            contextTokens: lastContextTokens,
          }),
          ...(cost && {
            estimatedCostUsd: cost.totalUsd,
            unpricedModels: cost.unpriced,
          }),
        };
      };
      if (configSystemPrompt !== undefined) {
        stateManager.setSystemPrompt(configSystemPrompt);
      }
      stateManager.setOutputFormat(outputSchema);
      let output: unknown;
      let outputAttempts = 0;
      const systemPrompt = stateManager.getSystemPrompt();

      // Adapter id reported by `loadThreadState`, set on every thread mode
      // (`new` calls it purely to learn the adapter id; its `state` is null).
      let threadAdapter: string | undefined;
      const rehydrateFromSlice = (slice: PersistedThreadState): void => {
        stateManager.mergeUpdate({
          tasks: new Map(slice.tasks),
          ...slice.custom,
        } as unknown as AgentStateUpdate<TState>);
        // Into the dedicated store, not custom state: a forked child
        // inherits the parent's log this way, and a session that does not
        // record still carries it forward into its own slice.
        if (slice.actionLog) stateManager.actionLog.restore(slice.actionLog);
        if (slice.fileNotices) stateManager.setFileNotices(slice.fileNotices);
        if (slice.memoryNotices) {
          stateManager.setMemoryNotices(slice.memoryNotices);
        }
        if (slice.lineage) stateManager.setLineage(slice.lineage);
        if (slice.sidecar) stateManager.setSidecar(slice.sidecar);
        if (slice.requestPrefixes) {
          stateManager.setRequestPrefixes(slice.requestPrefixes);
        }
      };
      // Sends only what the thread store lacks. A value another writer
      // rewrote since this session last saved it is sent again whole.
      const persistState = async (override?: {
        fileNotices?: FileNoticeRecord[];
      }): Promise<void> => {
        const pending = stateManager.preparePersist(override);
        const saved = await saveThreadState(
          threadId,
          pending.changes,
          threadKey,
        );
        if (!saved?.conflicts?.length) {
          pending.commit();
          return;
        }
        stateManager.forgetStored(saved.conflicts);
        const whole = stateManager.preparePersist(override);
        const resaved = await saveThreadState(
          threadId,
          whole.changes,
          threadKey,
        );
        if (resaved?.conflicts?.length) {
          throw toApplicationDefect(
            new Error(
              `Thread state refused values sent whole: ${resaved.conflicts.join(', ')}`,
            ),
          );
        }
        whole.commit();
      };
      // A forked or continued thread keeps its prompt cache on the route that
      // served it. A slice without a route predates route recording, when
      // every call went to the primary route.
      const inheritModelRoute = (slice: PersistedThreadState | null): void => {
        stateManager.setModelRoute(slice?.modelRoute ?? 'primary');
      };

      if (threadMode === 'fork' && sourceThreadId) {
        // Pull the source thread from the cold tier into Redis (if a
        // cold store is configured for this adapter) before the
        // in-Redis fork copy runs. Hydrate is a no-op when the source
        // is already hot or when no cold tier is wired.
        await hydrateThread(sourceThreadId, threadKey);
        const forkedThread = await forkThread(
          sourceThreadId,
          threadId,
          threadKey,
        );
        // If the caller asked to drop the tail of the forked thread
        // (e.g. subagent forking its parent mid-tool-call needs to
        // strip the orphan assistant `tool_use`), do it now — before
        // any rehydration / state load so the truncated thread is
        // what subsequent reads see.
        const truncate = (
          threadInit as {
            mode: 'fork';
            truncateAfterFork?: { fromMessageId: string };
          }
        ).truncateAfterFork;
        if (truncate?.fromMessageId) {
          await truncateThread(threadId, truncate.fromMessageId, threadKey);
        }
        // The fork's copy keeps the source's log and prompts in the store;
        // saves only add to them.
        const forked = await loadThreadState(threadId, threadKey, {
          omit: ['actionLog', 'requestPrefixes'],
        });
        threadAdapter = forked.adapter;
        stateManager.markStored(forked.state);
        if (forked.state) rehydrateFromSlice(forked.state);
        inheritModelRoute(forked.state);
        // The copied record describes the source thread, not this one.
        if (forked.state?.sidecar)
          stateManager.setSidecar(emptySidecarRecord());
        // The adapter's fork hooks or the truncate may have cut messages that
        // carried file or memory notices; what those told the model is told
        // again. The fork's message ids predate the truncate, so a truncate
        // forgets all.
        const keptMessageIds = truncate?.fromMessageId
          ? []
          : forkedThread?.messageIds;
        if (keptMessageIds) {
          const kept = new Set(keptMessageIds);
          const fileNotices = stateManager.getFileNotices();
          if (fileNotices) {
            stateManager.setFileNotices(keepNoticesIn(fileNotices, kept));
          }
          const memoryNotices = stateManager.getMemoryNotices();
          if (memoryNotices) {
            stateManager.setMemoryNotices(keepNoticesIn(memoryNotices, kept));
          }
        }
      } else if (threadMode === 'continue') {
        // Pull the thread from the cold tier into Redis before any
        // appends. No-op when the thread is already hot or when no
        // cold tier is wired.
        await hydrateThread(threadId, threadKey);
        // "continue" — thread already exists, just append the new message
        const continued = await loadThreadState(threadId, threadKey, {
          omit: ['requestPrefixes'],
        });
        threadAdapter = continued.adapter;
        stateManager.markStored(continued.state);
        if (continued.state) rehydrateFromSlice(continued.state);
        inheritModelRoute(continued.state);
      } else {
        if (appendSystemPrompt) {
          if (
            systemPrompt == null ||
            (typeof systemPrompt === 'string' && systemPrompt.trim() === '')
          ) {
            throw toApplicationDefect(
              new Error('No system prompt: pass systemPrompt to createSession'),
            );
          }
          await appendSystemMessage(threadId, uuid4(), systemPrompt, threadKey);
        } else {
          await initializeThread(threadId, threadKey);
        }
        // New threads have no persisted state to rehydrate, but we still
        // call `loadThreadState` to learn the adapter id (`state` is null).
        const loaded = await loadThreadState(threadId, threadKey);
        threadAdapter = loaded.adapter;
        stateManager.markStored(null);
      }
      loadedThreadAdapter = threadAdapter;

      // The ledger names this execution as a writer before anything is
      // saved, so a run that dies mid-way is still on record. A fork starts
      // its own ledger: the source's writers wrote the source, not the copy.
      const info = workflowInfo();
      const parent = info.parent && {
        workflowId: info.parent.workflowId,
        runId: info.parent.runId,
      };
      const root = info.root && {
        workflowId: info.root.workflowId,
        runId: info.root.runId,
      };
      const { groupSearchAttribute } = config;
      const inheritedGroupRunId = groupSearchAttribute
        ? firstKeyword(info.searchAttributes[groupSearchAttribute])
        : undefined;
      const group = resolveRunGroup({
        execution: { workflowId: info.workflowId, runId: info.runId },
        ...(parent && { parent }),
        ...(root && { root }),
        ...(inheritedGroupRunId !== undefined && { inheritedGroupRunId }),
        opensGroup: config.lineage?.group === 'new',
        threadMode,
        threadLedger: stateManager.getLineage() ?? null,
      });
      observability.relation = group.groupRelation;
      if (groupSearchAttribute && inheritedGroupRunId !== group.groupRunId) {
        upsertSearchAttributes({ [groupSearchAttribute]: [group.groupRunId] });
      }
      const agentExecution: AgentExecution = {
        execution: { workflowId: info.workflowId, runId: info.runId },
        workflowType: info.workflowType,
        agentName,
        ...(parent && { parent }),
        ...(root && { root }),
        ...group,
      };
      const { execution } = agentExecution;
      const writer: ThreadLineageWriter = {
        ...agentExecution,
        mode: threadMode,
        startedAt: new Date(sessionStartMs).toISOString(),
        sessions: 1,
      };
      stateManager.setLineage(
        threadMode === 'fork' && sourceThreadId
          ? forkLineage(
              {
                threadKey: threadKey ?? 'messages',
                threadId: sourceThreadId,
                forkedAt: writer.startedAt,
                byExecution: execution,
              },
              writer,
            )
          : upsertLineageWriter(
              threadMode === 'continue'
                ? (stateManager.getLineage() ?? emptyLineage())
                : emptyLineage(),
              writer,
            ),
      );

      // Baseline for `getLocal`/`getInherited`: exactly what this run
      // inherited from the thread (fork/continue) or its freshly-seeded
      // initial state (new) — captured now, before any tool/subagent call can
      // add to it.
      stateManager.markInherited();

      if (virtualFsConfig) {
        stateManager.setVirtualFs({
          fileTree: await resolveSessionFileTree(virtualFsConfig),
          ctx: virtualFsConfig.ctx,
        });
      } else if (skillFiles && !skillFilesSeeded) {
        // A hint, not a failure: a continued or image-baked sandbox may hold
        // the files, and the session cannot tell.
        log.warn(
          'Skill resources are served through the virtual filesystem and seeded into a sandbox the session creates; this session has neither, so ReadSkill lists files the agent may not be able to open. Bake them into the sandbox image or write them in onPostCreate.',
          { resourcePaths: Object.keys(skillFiles) },
        );
      }

      const loadedMemory =
        memoryConfig && (await memoryConfig.ops.loadMemory(memoryConfig.ctx));
      await appendHumanMessageWithNotice(buildContextMessage, {
        notice: (messageId) => {
          const memory =
            loadedMemory &&
            memoryNotice({
              set: loadedMemory,
              records: stateManager.getMemoryNotices(),
              messageId,
              format: memoryConfig,
            });
          if (memory) {
            stateManager.setMemoryNotices([
              ...(stateManager.getMemoryNotices() ?? []),
              memory.record,
            ]);
          }
          const notices = [
            memory && runMessage(memory.text),
            fileChanges?.initialNotice(messageId),
          ];
          return notices.filter(Boolean).join('\n\n') || undefined;
        },
      });

      let exitReason: SessionExitReason = 'completed';
      let finalMessage: M | null = null;
      let answerText: string | undefined;
      // The ids this session's turns were stored under: the boundary of its
      // own work in a thread other sessions also write to.
      let assistantMessageIds: { first: string; last: string } | undefined;

      // One call in flight at most; a turn that commits meanwhile is covered
      // by the next call, whose thread holds it anyway.
      const sidecarMaxEntries =
        sidecar?.maxEntries ?? DEFAULT_SIDECAR_MAX_ENTRIES;
      const sidecarMaxTextChars =
        sidecar?.maxTextChars ?? DEFAULT_SIDECAR_MAX_TEXT_CHARS;
      let sidecarRecord: SidecarRecord =
        stateManager.getSidecar() ?? emptySidecarRecord();
      // Entries are numbered as the thread counts its assistant messages: the
      // activity reports the turn its note ends at, and the note covers the
      // turns that committed since the previous call.
      let sidecarInFlight: Promise<void> | undefined;
      // Turn notes run here, so a session that leaves on `finalAfterRun`
      // cancels the one still out rather than wait on it.
      const sidecarCalls = new CancellationScope();
      let analysisDeferred = false;
      // Turns that committed while a call was out, and the id the last ended with.
      let sidecarPendingTurns = 0;
      let sidecarPendingThrough: string | undefined;
      let sidecarPendingContext: string[] = [];
      let sidecarPendingTurnSettings: SidecarTurnSettings[] = [];
      // This execution's turns that asked for checks; a continued thread
      // holds earlier executions' too.
      const ownTurnIds: string[] = [];
      let sidecarUsage: UsageByModel = {};
      let sidecarModel: string | undefined;
      // A continued thread's record also holds earlier executions' notes,
      // which the final call neither reads nor carries into the findings.
      const ownSidecarEntries: SidecarEntry[] = [];
      // An earlier session of this execution on the thread kept its own.
      const earlierThinking =
        sidecarRecord.thinking?.runId === execution.runId
          ? sidecarRecord.thinking.breakdown
          : undefined;
      const executionThinking = () =>
        thinkingBreakdown(ownSidecarEntries, earlierThinking);
      let analysis: RunAnalysis | undefined;
      const sidecarInput = (
        instruction: string,
        options: {
          throughMessageId?: string;
          withMap?: boolean;
          scope?: AssistantMessageIds;
          maxTokens?: number;
          effort?: SidecarEffort;
          requireTool?: string;
          reasoningTurns?: number;
          numberTurns?: boolean;
        } = {},
      ) => ({
        observability,
        threadId,
        ...(threadKey !== undefined && { threadKey }),
        agentName,
        instruction,
        ...(sidecar?.modelSettings && { modelSettings: sidecar.modelSettings }),
        ...(sidecarCategories && { categories: sidecarCategories }),
        ...(sidecarFields && { noteFields: sidecarFields }),
        ...(options.throughMessageId !== undefined && {
          throughMessageId: options.throughMessageId,
        }),
        ...(options.withMap && { withMap: true }),
        ...(options.scope && { scope: options.scope }),
        ...(options.maxTokens !== undefined && {
          maxTokens: options.maxTokens,
        }),
        ...(options.effort && { effort: options.effort }),
        ...(options.requireTool && { requireTool: options.requireTool }),
        ...(options.reasoningTurns !== undefined && {
          reasoningTurns: options.reasoningTurns,
        }),
        ...(options.numberTurns && { numberTurns: true }),
      });
      const takeSidecarUsage = (response: {
        model?: string;
        usage?: TokenUsage;
      }) => {
        if (response.model) sidecarModel = response.model;
        if (!response.usage) return;
        stateManager.updateUsage(response.usage, response.model);
        sidecarUsage = addUsageByModel(
          sidecarUsage,
          toUsageByModel(response.usage, response.model),
        );
      };
      /**
       * A fork holds a copy of its source: this thread's own turns run from
       * the first assistant message its writers recorded, which is how the
       * inspection tools cut it, so notes and map are numbered alike.
       */
      const sidecarScope = (
        throughMessageId: string | undefined,
      ): AssistantMessageIds | undefined => {
        const ledger = stateManager.getLineage();
        const first = forkTurnsFrom(ledger) ?? assistantMessageIds?.first;
        return ledger?.source && first !== undefined
          ? {
              first,
              last: throughMessageId ?? assistantMessageIds?.last ?? first,
            }
          : undefined;
      };
      const runSidecarTurn = async (
        turns: number,
        throughMessageId: string | undefined,
        context: string[],
        settings: SidecarTurnSettings | undefined,
      ): Promise<void> => {
        if (!sidecar) return;
        try {
          const previous =
            sidecarRecord.entries[sidecarRecord.entries.length - 1]?.text;
          const instruction = (
            sidecar.turnInstruction ?? sidecarTurnInstruction
          )(
            {
              turns,
              ...(previous !== undefined && { previous }),
              ...(context.length > 0 && { context: [...new Set(context)] }),
            },
            sidecarGuidance,
          );
          const scope = sidecarScope(throughMessageId);
          const response = await sidecar.run(
            sidecarInput(instruction, {
              throughMessageId,
              reasoningTurns: turns,
              ...(scope && { scope }),
              ...settings,
            }),
          );
          takeSidecarUsage(response);
          const toTurn = Math.max(1, response.turns);
          const note = parseTurnNote(
            sidecarAnswer(response, SIDECAR_NOTE_TOOL),
            sidecarCategories,
            sidecarGuidance?.refKinds,
            sidecarFields,
          );
          const entry: SidecarEntry = {
            fromTurn: Math.max(1, toTurn - turns + 1),
            toTurn,
            ...note,
            text: capText(note.text, sidecarMaxTextChars),
            ...(response.reasoningChars && {
              thinkingChars: response.reasoningChars,
            }),
            ...(response.model && { model: response.model }),
            at: new Date().toISOString(),
          };
          ownSidecarEntries.push(entry);
          const { thinking: _earlier, ...appended } = appendSidecarEntry(
            sidecarRecord,
            entry,
            sidecarMaxEntries,
          );
          const breakdown = executionThinking();
          sidecarRecord = {
            ...appended,
            ...(breakdown && {
              thinking: { runId: execution.runId, breakdown },
            }),
          };
          stateManager.setSidecar(sidecarRecord);
          await sidecar.onEntry?.(entry);
        } catch (error) {
          // The run is being cancelled with it; nothing to report.
          if (isCancellation(error)) return;
          log.warn('sidecar call failed', {
            agentName,
            threadId,
            turns,
            ...(throughMessageId !== undefined && { throughMessageId }),
            ...handledTemporalFailure('session.sidecar', error),
          });
        }
      };
      const forcedFinal = async (
        instruction: string,
        options: Parameters<typeof sidecarInput>[1],
      ) => {
        if (!sidecar) return undefined;
        try {
          const response = await sidecar.run(
            sidecarInput(instruction, {
              ...options,
              requireTool: SIDECAR_ANALYSIS_TOOL,
            }),
          );
          takeSidecarUsage(response);
          const answer = sidecarAnswer(response, SIDECAR_ANALYSIS_TOOL);
          return {
            answer,
            parsed: parseFinalAnalysis(
              answer,
              SUBMIT_ANALYSIS,
              sidecarCategories,
            ),
          };
        } catch (error) {
          if (isCancellation(error)) throw error;
          log.warn('sidecar forced final call failed', {
            agentName,
            threadId,
            ...handledTemporalFailure('session.sidecar_final', error),
          });
          return undefined;
        }
      };
      const finishSidecar = async (): Promise<RunAnalysis | undefined> => {
        if (!sidecar) return undefined;
        const final =
          sidecar.finalInstruction ??
          sidecarFinalInstruction({
            ...(sidecarGuidance && { guidance: sidecarGuidance }),
            context: sidecarContextsFor(sidecarRecord, ownTurnIds),
            notes: ownSidecarEntries,
          });
        let summary: RunAnalysis['summary'];
        let findings: RunAnalysis['findings'] = [];
        let reviewNotes: RunAnalysis['reviewNotes'];
        let dismissed: RunAnalysis['dismissed'];
        let finalText: string | undefined;
        let finalIssues: string | undefined;
        let map: RunAnalysis['map'];
        let counts: RunAnalysis['counts'];
        if (final !== false) {
          try {
            const scope = sidecarScope(assistantMessageIds?.last);
            const finalOptions = {
              ...(assistantMessageIds && {
                throughMessageId: assistantMessageIds.last,
              }),
              ...(scope && { scope }),
              maxTokens:
                sidecar.finalMaxTokens ?? DEFAULT_SIDECAR_FINAL_MAX_TOKENS,
              numberTurns: true,
            };
            let response = await sidecar.run(
              sidecarInput(final, { ...finalOptions, withMap: true }),
            );
            takeSidecarUsage(response);
            map = response.map;
            counts = response.counts;
            let answer = sidecarAnswer(response, SIDECAR_ANALYSIS_TOOL);
            let parsed = parseFinalAnalysis(
              answer,
              SUBMIT_ANALYSIS,
              sidecarCategories,
            );
            if (!parsed.ok) {
              response = await sidecar.run(
                sidecarInput(`${final}\n\n${parsed.complaint}`, finalOptions),
              );
              takeSidecarUsage(response);
              answer = sidecarAnswer(response, SIDECAR_ANALYSIS_TOOL);
              parsed = parseFinalAnalysis(
                answer,
                SUBMIT_ANALYSIS,
                sidecarCategories,
              );
            }
            if (!parsed.ok) {
              const forced = await forcedFinal(
                `${final}\n\n${parsed.complaint}`,
                finalOptions,
              );
              if (
                forced &&
                (forced.parsed.ok || forced.answer.input !== undefined)
              ) {
                answer = forced.answer;
                parsed = forced.parsed;
              }
            }
            finalIssues = parsed.issues;
            if (parsed.ok) {
              const settled = settleFinalReport(
                parsed.value,
                ownSidecarEntries,
                sidecarGuidance?.refKinds,
              );
              summary = {
                v: 1,
                ...settled.summary,
                ...(sidecarModel && { model: sidecarModel }),
                promptVersion: SIDECAR_PROMPT_VERSION,
              };
              ({ findings, reviewNotes, dismissed } = settled);
            } else {
              finalText = capText(
                sidecarAnswerText(answer),
                sidecarMaxTextChars,
              );
            }
          } catch (error) {
            if (isCancellation(error)) throw error;
            log.warn('sidecar final call failed', {
              agentName,
              threadId,
              ...handledTemporalFailure('session.sidecar_final', error),
            });
          }
        }
        if (final !== false && !summary) {
          findings = findingsFromNotes(ownSidecarEntries);
        }
        const usage = sessionTokenUsage(
          toSessionUsage(sidecarUsage, sidecarUsage, 0),
        );
        const thinking = executionThinking();
        const result: RunAnalysis = {
          v: 2,
          ...agentExecution,
          thread: { threadKey: threadKey ?? 'messages', threadId },
          threadMode,
          status: stateManager.getStatus(),
          exitReason,
          turns: stateManager.getTurns(),
          ...(summary && { summary }),
          findings,
          ...(reviewNotes && { reviewNotes }),
          ...(dismissed && dismissed.length > 0 && { dismissed }),
          entries: sidecarRecord.entries,
          entriesDropped: sidecarRecord.dropped,
          ...(thinking && { thinking }),
          ...(map && { map }),
          ...(counts && { counts }),
          analysisStatus: summary ? 'complete' : 'no_final',
          ...(finalText !== undefined && { finalText }),
          ...(finalIssues !== undefined && { finalIssues }),
          ...(sidecarModel && { model: sidecarModel }),
          ...(Object.keys(sidecarUsage).length > 0 && { usage }),
          promptVersion: SIDECAR_PROMPT_VERSION,
          analysedAt: new Date().toISOString(),
        };
        sidecarRecord = { ...sidecarRecord, analysis: result };
        stateManager.setSidecar(sidecarRecord);
        return result;
      };
      /** One call for everything pending; what commits meanwhile gets the next. */
      const launchSidecar = (): void => {
        const turns = sidecarPendingTurns;
        const throughMessageId = sidecarPendingThrough;
        const context = sidecarPendingContext;
        const settings = mergeSidecarTurnSettings(sidecarPendingTurnSettings);
        sidecarPendingTurns = 0;
        sidecarPendingThrough = undefined;
        sidecarPendingContext = [];
        sidecarPendingTurnSettings = [];
        sidecarInFlight = sidecarCalls
          .run(() => runSidecarTurn(turns, throughMessageId, context, settings))
          .finally(() => {
            sidecarInFlight = undefined;
            if (sidecarPendingTurns > 0) launchSidecar();
          });
      };
      const scheduleSidecar = (
        throughMessageId: string | undefined,
        context: readonly string[] = [],
        turnSettings: readonly SidecarTurnSettings[] = [],
      ): void => {
        // As kept, so a later analysis is asked what this one is.
        const checks = normaliseSidecarContexts(context);
        // Kept whether or not a sidecar runs: an analysis after the run reads it.
        if (throughMessageId !== undefined && checks.length > 0) {
          sidecarRecord = appendSidecarContext(
            sidecarRecord,
            throughMessageId,
            checks,
          );
          stateManager.setSidecar(sidecarRecord);
          ownTurnIds.push(throughMessageId);
        }
        if (!sidecar) return;
        sidecarPendingTurns++;
        sidecarPendingThrough = throughMessageId;
        sidecarPendingContext.push(...checks);
        // Each turn's own, so a turn that asked nothing keeps the session's.
        sidecarPendingTurnSettings.push({
          ...sidecar.turnSettings,
          ...mergeSidecarTurnSettings(turnSettings),
        });
        if (!sidecarInFlight) launchSidecar();
      };

      if (hooks.onSessionStart) {
        await hooks.onSessionStart({
          observability,
          threadId,
          agentName,
          metadata,
        });
      }

      log.info('session started', {
        agentName,
        threadId,
        threadMode,
        maxTurns,
        ...(sandboxId && { sandboxId }),
      });

      // After `onSessionStart`, so a hook that throws leaves no orphan start.
      if (actionLogEmit) {
        actionLogEmit(
          { kind: 'session.start', threadMode, threadId },
          { kind: 'session.start' },
        );
      }

      sandboxInSetup = undefined;
      try {
        // Per-turn assistant message id. Pre-generated in the workflow
        // so the runAgent activity can truncate the thread from this id
        // on entry (deterministic rewind + time-travel via Temporal
        // workflow reset). On a rewind retry we keep the same id so the
        // prior attempt's assistant + tool results are wiped by the next
        // runAgent call.
        let assistantId: string | undefined;
        // Set while a rewound turn waits for the retry that truncates it.
        let rewoundTurn: { committed: typeof assistantMessageIds } | undefined;
        // Leaving with no retry to truncate it: drop the turn now, or the
        // thread keeps a tool call without its result.
        const dropRewoundTurn = async (): Promise<void> => {
          if (!rewoundTurn || assistantId === undefined) return;
          await discardMessage(threadId, assistantId, threadKey);
          assistantId = undefined;
          // The dropped message no longer bounds this run's turns.
          assistantMessageIds = rewoundTurn.committed;
          rewoundTurn = undefined;
          const ledger = stateManager.getLineage();
          if (ledger) {
            stateManager.setLineage(
              setLineageWriterRange(ledger, execution, assistantMessageIds),
            );
          }
        };
        // Returning with children still running would strand the sandbox,
        // snapshot and browser bookkeeping the `finally` below drains, and
        // drop their usage and state updates. Covers the `max_turns` and
        // `waiting_for_input` exits, which bypass the in-loop guard.
        for (;;) {
          while (
            stateManager.isRunning() &&
            !stateManager.isTerminal() &&
            stateManager.getTurns() < turnLimit
          ) {
            const usageSoFar = budget ? getSessionUsage() : undefined;
            if (
              budget?.maxCostUsd !== undefined &&
              usageSoFar?.unpricedModels?.length
            ) {
              throw toApplicationDefect(
                new Error(
                  `A session budget with maxCostUsd needs a price for every model it uses; missing: ${usageSoFar.unpricedModels.join(', ')}.`,
                ),
              );
            }
            const exceeded =
              budget && usageSoFar
                ? exceededBudgetLimit(usageSoFar, budget)
                : undefined;
            if (exceeded) {
              await dropRewoundTurn();
              exitReason = 'budget_exceeded';
              stateManager.fail();
              log.warn('session budget reached', {
                agentName,
                threadId,
                limit: exceeded,
                [exceeded]: budget?.[exceeded],
              });
              break;
            }
            stateManager.incrementTurns();
            rewoundTurn = undefined;
            const currentTurn = stateManager.getTurns();
            const turnStartMs = Date.now();

            log.debug('turn started', {
              agentName,
              threadId,
              turn: currentTurn,
            });

            if (actionLogEmit) {
              actionLogEmit(
                { kind: 'turn.start', turn: currentTurn },
                { kind: 'turn.start' },
              );
            }

            stateManager.setTools(toolRouter.getToolDefinitions());

            // Fresh turns only: a rewind retry re-runs `runAgent`, which
            // truncates from `assistantId` and would wipe a notification
            // appended here. Unreported entries keep for the committed turn.
            if (assistantId === undefined && backgroundSubagents) {
              const settled = backgroundSubagents.takeUnreported();
              if (settled.length > 0) {
                log.info('delivering background subagent results', {
                  agentName,
                  threadId,
                  turn: currentTurn,
                  taskIds: settled.map(
                    (e: SettledBackgroundSubagent) => e.taskId,
                  ),
                });
                await appendSessionMessage(async () =>
                  buildSubagentNotification
                    ? await buildSubagentNotification(settled)
                    : (formatSubagentNotification(
                        settled,
                      ) as unknown as TContent),
                );
              }
            }
            if (assistantId === undefined) {
              const settled = backgroundTools.takeUnreported();
              if (settled.length > 0) {
                log.info('delivering background tool results', {
                  agentName,
                  threadId,
                  turn: currentTurn,
                  taskIds: settled.map((e) => e.taskId),
                });
                await appendSessionMessage(
                  async () =>
                    formatBackgroundToolNotification(
                      settled,
                    ) as unknown as TContent,
                );
              }
            }

            // Fresh turns only too, for the same reason. A stopped session
            // makes no call to answer them: they stay in the inbox and come
            // back undelivered.
            if (assistantId === undefined && !stopped) {
              await deliverDueMessages();
              answerFinished = false;
            }

            assistantId ??= uuid4();

            const recordInterruptedTurn = (): void => {
              if (!actionLogEmit) return;
              actionLogEmit(
                {
                  kind: 'turn.end',
                  turn: currentTurn,
                  outcome: 'interrupted',
                  toolCallCount: 0,
                  durationMs: Date.now() - turnStartMs,
                },
                { kind: 'turn.end' },
              );
            };

            // A stop during the awaits above has no call to cancel; start none.
            // A message update that woke the loop set it running again, so
            // park it again, or the loop spins to the turn cap.
            if (stopped) {
              recordInterruptedTurn();
              assistantId = undefined;
              stateManager.waitForInput();
              continue;
            }

            const fixedRoute = stateManager.getModelRoute();
            // Its own scope, so a message sent to interrupt cancels this call
            // and nothing else. Anything that arrived before it started was
            // delivered above: nothing awaits in between.
            const modelCall = new CancellationScope();
            let interrupted = false;
            interruptModelCall = () => {
              interrupted = true;
              modelCall.cancel();
            };
            let response: Awaited<ReturnType<typeof runAgent>>;
            try {
              response = await modelCall.run(() =>
                runAgent({
                  observability,
                  threadId,
                  threadKey,
                  agentName,
                  metadata,
                  assistantMessageId: assistantId as string,
                  ...(fixedRoute !== undefined && { modelRoute: fixedRoute }),
                  ...(backgroundPending() && { backgroundPending: true }),
                  ...(modelSettings && { modelSettings }),
                }),
              );
            } catch (error) {
              // The session's own cancellation flies on; only the interrupt is
              // handled here.
              if (
                !interrupted ||
                !isCancellation(error) ||
                CancellationScope.current().consideredCancelled
              ) {
                throw error;
              }
              log.info(
                stopped
                  ? 'model call interrupted by a stop'
                  : 'model call interrupted by a message',
                { agentName, threadId, turn: currentTurn },
              );
              // The activity may still finish and write its response, or have
              // written part of the turn already: discard the id, so neither
              // stays in the thread.
              await discardMessage(threadId, assistantId, threadKey);
              threadStream?.publishThreadRewind(threadId, assistantId);
              recordInterruptedTurn();
              assistantId = undefined;
              continue;
            } finally {
              interruptModelCall = undefined;
            }
            const {
              message,
              rawToolCalls,
              usage,
              model,
              failedAttemptUsage,
              modelRoute,
              resultAppended,
              createdAt,
            } = response;
            if (fixedRoute === undefined) {
              stateManager.setModelRoute(modelRoute ?? 'primary');
              if (modelRoute !== undefined && modelRoute !== 'primary') {
                log.warn(
                  'first model call fell back; thread fixed to fallback route',
                  {
                    agentName,
                    threadId,
                    modelRoute,
                  },
                );
              }
            }

            // Kept for a rewind that ends the run, which discards this turn's message.
            const committedAssistantMessageIds = assistantMessageIds;
            assistantMessageIds = {
              first: assistantMessageIds?.first ?? assistantId,
              last: assistantId,
            };
            // On the ledger now, not only at exit: a save mid-run (a subagent
            // forking this thread) persists the sidecar's notes, and a reader
            // numbers a fork's turns from this range as the sidecar does.
            const ledger = stateManager.getLineage();
            if (ledger) {
              // So the thread can be sent again as it was once this execution
              // is gone.
              const prefix: RequestPrefix = {
                systemPrompt: stateManager.getSystemPrompt(),
                tools: stateManager.getTools(),
                ...(sidecarGuidance && { sidecar: sidecarGuidance }),
              };
              const requestPrefix = requestPrefixFingerprint(prefix);
              const updated = updateLineageWriter(ledger, execution, {
                assistantMessageIds,
                requestPrefix,
              });
              stateManager.setLineage(updated);
              // A prompt that changes turn by turn must not pile up copies.
              stateManager.setRequestPrefixes(
                namedRequestPrefixes(
                  {
                    ...stateManager.getRequestPrefixes(),
                    [requestPrefix]: prefix,
                  },
                  updated,
                ) ?? {},
              );
            }
            if (!resultAppended) {
              await appendAgentMessage(
                threadId,
                assistantId,
                message,
                threadKey,
              );
            } else {
              // The invoker appended it inside its activity.
              threadStream?.publishThreadMessage({
                threadId,
                messageId: assistantId,
                role: 'assistant',
                content: message,
                ...(createdAt && { createdAt }),
              });
            }

            if (usage) {
              stateManager.updateUsage(usage, model);
              const context = contextTokens(usage);
              if (context > 0) lastContextTokens = context;
            }
            if (failedAttemptUsage) {
              stateManager.updateUsage({ byModel: failedAttemptUsage });
            }

            if (!firstModelResponseTold) {
              firstModelResponseTold = true;
              onFirstModelResponse?.();
            }

            log.debug('model response received', {
              agentName,
              threadId,
              turn: currentTurn,
              toolCallCount: rawToolCalls.length,
              ...(model && { model }),
              ...(usage && { usage }),
              ...(failedAttemptUsage && { failedAttemptUsage }),
            });

            // One closure for the turn's four exits: three committed, one
            // rewound. Recorded before `onTurnComplete` on each.
            const recordTurnEnd = (outcome: 'committed' | 'rewound'): void => {
              if (!actionLogEmit) return;
              actionLogEmit(
                {
                  kind: 'turn.end',
                  turn: currentTurn,
                  outcome,
                  toolCallCount: rawToolCalls.length,
                  durationMs: Date.now() - turnStartMs,
                  ...(model && { model }),
                  ...(usage && { usage }),
                },
                { kind: 'turn.end' },
              );
            };

            if (!toolRouter.hasTools() || rawToolCalls.length === 0) {
              // The model is done but its subagents are not, or one finished
              // while it answered and it has not seen the result. The turn
              // just spent is already counted, so `maxTurns` still bounds this.
              const pending = backgroundPending();
              const unreported =
                !pending &&
                ((backgroundSubagents?.hasUnreported() ?? false) ||
                  backgroundTools.hasUnreported());
              if (pending || unreported) {
                log.info('waiting for background work before ending turn', {
                  agentName,
                  threadId,
                  turn: currentTurn,
                  pending: backgroundPendingIds(),
                });
                await awaitBackground();
                assistantId = undefined;
                recordTurnEnd('committed');
                scheduleSidecar(assistantMessageIds?.last);
                if (hooks.onTurnComplete) {
                  await hooks.onTurnComplete({
                    threadId,
                    agentName,
                    turn: currentTurn,
                    toolCallCount: rawToolCalls.length,
                    ...(model && { model }),
                    ...(usage && { usage }),
                  });
                }
                continue;
              }
              recordTurnEnd('committed');
              scheduleSidecar(assistantMessageIds?.last);
              if (hooks.onTurnComplete) {
                await hooks.onTurnComplete({
                  threadId,
                  agentName,
                  turn: currentTurn,
                  toolCallCount: rawToolCalls.length,
                  ...(model && { model }),
                  ...(usage && { usage }),
                });
              }
              // Messages sent while it answered are answered next, here.
              if (inbox.length > 0) {
                assistantId = undefined;
                answerFinished = true;
                continue;
              }
              let answer: unknown;
              if (outputSchema) {
                const parsed = parseFinalOutput(response.text, outputSchema);
                if (!parsed.success) {
                  if (outputAttempts >= outputRetries) {
                    throw toApplicationFailure(
                      new LlmSchemaInvalid(parsed.problem),
                    );
                  }
                  outputAttempts++;
                  await appendSessionMessage(
                    () =>
                      outputCorrection(parsed.problem) as unknown as TContent,
                  );
                  assistantId = undefined;
                  continue;
                }
                answer = parsed.data;
              }
              if (hooks.onBeforeComplete && !stopped) {
                const verdict = await hooks.onBeforeComplete({
                  threadId,
                  agentName,
                  turn: currentTurn,
                  finalMessage: message,
                  ...(answer !== undefined && { output: answer }),
                });
                if (verdict?.continueWith !== undefined) {
                  const { continueWith } = verdict;
                  await appendSessionMessage(
                    () => continueWith as unknown as TContent,
                  );
                  assistantId = undefined;
                  continue;
                }
              }
              stateManager.complete();
              exitReason = 'completed';
              finalMessage = message;
              answerText = response.text || undefined;
              output = answer;
              break;
            }

            // A rewind truncates every result appended below, so whatever
            // they told the model about files must be told again.
            const restoreFileChanges = fileChanges?.checkpoint();
            // So does a child that forks this thread mid-turn: it drops this
            // turn's results, so its slice records only what came before.
            const fileNoticesBeforeResults = stateManager.getFileNotices();
            const fileChangePrefix = (
              messageId: string,
            ): { prefix?: string } => {
              const prefix = fileChanges?.takeNotice(messageId);
              return prefix ? { prefix } : {};
            };
            const parsedToolCalls: ParsedToolCallUnion<T>[] = [];
            for (const tc of rawToolCalls) {
              if (tc.incomplete) {
                const messageId = uuid4();
                await appendToolResult(messageId, {
                  threadId,
                  threadKey,
                  toolCallId: tc.id ?? '',
                  toolName: tc.name,
                  content: JSON.stringify({
                    error: `"${tc.name}" was not run: your response reached its output token limit while writing this call, so its arguments were cut short. Send less in one call, splitting the rest across further calls.`,
                  }),
                  ...fileChangePrefix(messageId),
                });
                continue;
              }
              try {
                parsedToolCalls.push(toolRouter.parseToolCall(tc));
              } catch (error) {
                const messageId = uuid4();
                await appendToolResult(messageId, {
                  threadId,
                  threadKey,
                  toolCallId: tc.id ?? '',
                  toolName: tc.name,
                  content: JSON.stringify({
                    error: `Invalid tool call for "${tc.name}": ${error instanceof Error ? error.message : String(error)}`,
                  }),
                  ...fileChangePrefix(messageId),
                });
              }
            }

            // Hand handlers a way to persist the parent's slice mid-loop
            // (subagents that fork or continue the parent's thread need
            // this — otherwise the child loads a stale snapshot from the
            // prior session, since `saveThreadState` would otherwise only
            // run in the `finally` below).
            //
            // Memoized per-batch so a single assistant message that emits
            // N parallel subagent calls only writes the slice once.
            // Persisting again later in the same turn is a no-op anyway
            // (the slice doesn't mutate between handler dispatch and the
            // batch's last `executeChild`), and Redis/cold-store writes
            // aren't free.
            let persistInflight: Promise<void> | undefined;
            const persistThreadStateOnce = (): Promise<void> => {
              persistInflight ??= persistState(
                fileNoticesBeforeResults !== undefined
                  ? { fileNotices: fileNoticesBeforeResults }
                  : undefined,
              );
              return persistInflight;
            };

            const toolCallResults = await toolRouter.processToolCalls(
              parsedToolCalls,
              {
                turn: currentTurn,
                ...(sandboxId !== undefined && { sandboxId }),
                sandboxCalls,
                ...(browserSessionId !== undefined && { browserSessionId }),
                ...(assistantId !== undefined && {
                  assistantMessageId: assistantId,
                }),
                persistThreadState: persistThreadStateOnce,
              },
            );

            for (const result of toolCallResults) {
              if (!result.usage) continue;
              // A subagent reports its usage again on its own run.
              if (subagentToolNames.has(result.name)) {
                stateManager.updateSubagentUsage(result.usage);
              } else {
                stateManager.updateUsage(result.usage);
              }
            }

            const rewind = toolCallResults.rewind;
            if (rewind) {
              restoreFileChanges?.();
              log.info('rewinding turn', {
                agentName,
                threadId,
                turn: currentTurn,
                toolCallId: rewind.toolCallId,
                toolName: rewind.toolName,
              });
              // Keep the same assistantId for the retry. The next
              // runAgent call will call truncateFromId(assistantId) on
              // entry, wiping the bad assistant message + any already
              // appended tool results before re-invoking the LLM. The
              // turn counter is intentionally NOT rolled back — each
              // rewind still consumes one of the `maxTurns` budget so a
              // misbehaving tool cannot spin the session forever.
              recordTurnEnd('rewound');
              threadStream?.publishThreadRewind(threadId, assistantId);
              rewoundTurn = { committed: committedAssistantMessageIds };
              // Parked from here, no retry truncates the thread.
              if (stopped) await dropRewoundTurn();
              continue;
            }

            // Turn committed: fresh id for the next turn.
            assistantId = undefined;
            recordTurnEnd('committed');
            scheduleSidecar(
              assistantMessageIds?.last,
              toolCallResults.flatMap((result) => result.sidecarContext ?? []),
              toolCallResults.flatMap((result) => result.sidecarTurn ?? []),
            );

            if (hooks.onTurnComplete) {
              await hooks.onTurnComplete({
                threadId,
                agentName,
                turn: currentTurn,
                toolCallCount: rawToolCalls.length,
                ...(model && { model }),
                ...(usage && { usage }),
              });
            }
          }

          if (!backgroundPending()) break;
          log.info('session loop ended with background work pending', {
            agentName,
            threadId,
            pending: backgroundPendingIds(),
          });
          await awaitBackground();
          // Re-checks the loop condition: a `waiting_for_input` session
          // answered while we waited resumes here.
        }
        // From here, what is still in the inbox comes back undelivered.
        acceptingMessages = false;

        // A message that woke a stopped session on its last allowed turn set
        // it running again after the loop could park it: it is still parked.
        if (stopped && stateManager.isRunning()) stateManager.waitForInput();
        if (stateManager.getTurns() >= turnLimit && stateManager.isRunning()) {
          await dropRewoundTurn();
          exitReason = 'max_turns';
          stateManager.fail();
          log.warn('session hit max turns', {
            agentName,
            threadId,
            maxTurns: turnLimit,
          });
        } else if (stateManager.getStatus() === 'WAITING_FOR_INPUT') {
          // A tool put the agent into WAITING_FOR_INPUT (e.g. an AskUser
          // tool). The loop's `isRunning()` guard then exited cleanly; we
          // report a dedicated exit reason rather than the misleading
          // default `"completed"`, so callers can distinguish a finished
          // session from one parked waiting on external input.
          exitReason = 'waiting_for_input';
          log.info('session waiting for input', { agentName, threadId });
        }
      } catch (error) {
        // A cancellation is never an error, and it is read before
        // classification: an aborted request leaves transient-looking traces
        // in the cause chain, and classifying one would hand the boundary an
        // application failure to fail the run with instead of a cancellation
        // to cancel it with.
        if (decodeFailure(error).tag === 'Cancelled') {
          exitReason = 'cancelled';
          stateManager.cancel();
          throw error;
        }
        exitReason = 'failed';
        stateManager.fail();
        // A provider signal we recognise becomes a typed failure, so the retry
        // hint and the provider code travel with it. A Temporal failure flies
        // unchanged, which keeps the envelope on an activity's typed failure
        // rather than rebuilding it as an untagged one.
        const classified = classifyThrow(error, { source: 'agent-session' });
        if (classified) throw toApplicationFailure(classified);
        throw error instanceof TemporalFailure
          ? error
          : toApplicationDefect(error);
      } finally {
        acceptingMessages = false;
        // Cancellation must not cancel the persistence and teardown activities
        // themselves. Drain cancelled children before closing the parent, so
        // their own cleanup can finish before the parent-close policy fires.
        await CancellationScope.nonCancellable(async () => {
          if (backgroundSubagents?.hasPending()) {
            log.warn('cancelling background subagents on session exit', {
              agentName,
              threadId,
              exitReason,
              pending: backgroundSubagents.pendingIds(),
            });
            cancelBackgroundSubagents?.();
            await backgroundSubagents.awaitPending();
          }
          if (backgroundTools.hasPending()) {
            log.warn('cancelling background tool tasks on session exit', {
              agentName,
              threadId,
              exitReason,
              pending: backgroundTools.pendingIds(),
            });
            backgroundTools.cancel();
            await backgroundTools.awaitPending();
          }

          // Before the state save below, so the entry travels with the thread.
          // Synchronous, so it lands on a cancelled or failed exit too — the
          // catch above has already set `exitReason` by now.
          if (actionLogEmit) {
            actionLogEmit(
              {
                kind: 'session.end',
                exitReason,
                turns: stateManager.getTurns(),
                durationMs: Date.now() - sessionStartMs,
              },
              { kind: 'session.end' },
            );
          }

          // The sidecar's final word, before the state it lands in is saved.
          // A cancelled run gets none: its activity would be cancelled too.
          // Nor does one parked for input: the person waits on this exit to
          // see the question, and the run that answers it analyses again.
          if (sidecar?.finalAfterRun && exitReason !== 'cancelled') {
            sidecarPendingTurns = 0;
            sidecarCalls.cancel();
            while (sidecarInFlight) await sidecarInFlight;
            analysisDeferred = exitReason !== 'waiting_for_input';
          } else if (sidecar && exitReason !== 'cancelled') {
            // A call that ends with another queued starts it, so wait again.
            while (sidecarInFlight) await sidecarInFlight;
            if (exitReason !== 'waiting_for_input') {
              analysis = await finishSidecar();
            }
          }

          if (lazyStart) {
            try {
              await sandboxCalls.settled();
            } catch {
              // A start this exit cancelled made no sandbox to keep track of.
            }
          }

          // Before the state save, so what it could not store travels with
          // the thread to its next session.
          const syncSandbox = virtualFsConfig?.syncSandbox;
          if (syncSandbox && sandboxId) {
            let synced: SandboxSyncResult | undefined;
            try {
              synced = await syncSandbox(sandboxId);
            } catch (syncError) {
              log.warn('the sandbox sync failed', {
                agentName,
                threadId,
                sandboxId,
                ...handledTemporalFailure('session.sandbox_sync', syncError),
              });
            }
            if (synced) {
              if (synced.fileWrites) {
                await refreshFileTree?.();
                learnFileWrites?.(synced.fileWrites, assistantMessageIds?.last);
              }
              fileChanges?.leave(synced.unsynced, assistantMessageIds?.last);
            }
          }

          const ledger = stateManager.getLineage();
          if (ledger) {
            stateManager.setLineage(
              updateLineageWriter(ledger, execution, {
                endedAt: new Date().toISOString(),
                exitReason,
                status: stateManager.getStatus(),
                ...(assistantMessageIds && { assistantMessageIds }),
              }),
            );
          }

          // Persist the task map + custom state slice alongside the thread so
          // a future `continue` / `fork` run can rehydrate it. Runs on every
          // exit path (completed, failed, cancelled, max_turns,
          // waiting_for_input timeout). Best-effort: failures here must not
          // mask the original exit reason / error.
          try {
            await persistState();
          } catch (persistError) {
            log.warn('failed to persist thread state', {
              agentName,
              threadId,
              ...handledTemporalFailure(
                'session.thread_state_persist',
                persistError,
              ),
            });
          }

          // Archive the thread to the durable cold tier (S3 / R2 / etc.)
          // after the state slice has been written. No-op when no cold
          // store is wired into the adapter. Best-effort — failures
          // must not mask the original exit reason and the thread is
          // still readable from Redis via its TTL window.
          try {
            await flushThread(threadId, threadKey);
          } catch (flushError) {
            log.warn('failed to flush thread to cold tier', {
              agentName,
              threadId,
              ...handledTemporalFailure('session.cold_tier_flush', flushError),
            });
          }

          const sessionUsage = getSessionUsage();
          await callSessionEnd(
            exitReason,
            sessionUsage.turns,
            sessionTokenUsage(sessionUsage),
            sessionUsage.ownByModel,
            sessionUsage.contextTokens,
          );

          if (sandboxOwned && sandboxId && sandboxOps) {
            switch (resolvedShutdown) {
              case 'destroy':
                await destroyOwnedSandbox(sandboxId);
                break;
              case 'pause':
              case 'pause-until-parent-close':
                await wideOps().pauseSandbox(sandboxId);
                break;
              case 'keep':
              case 'keep-until-parent-close':
                break;
              case 'snapshot':
                exitSnapshot = await wideOps().snapshotSandbox(sandboxId);
                await destroyOwnedSandbox(sandboxId);
                break;
            }
          }

          if (
            browserOwned &&
            browserSessionId &&
            browserOps &&
            resolvedBrowserShutdown === 'destroy'
          ) {
            // Tear down the owned browser and fire the close hook together in a
            // non-cancellable scope so both still run when the session is
            // cancelled/superseded — otherwise a supersede would strand the cloud
            // browser and any external lease acquired around it. `onBrowserClose`
            // only fires here, on an actual destroy: for "keep" /
            // "keep-until-parent-close" the browser (and any resource held
            // around it, e.g. a per-system lease) is still alive, so firing it
            // would release that resource — or mark a live view "closed" — while
            // the session is still usable.
            const sessionId = browserSessionId;
            await CancellationScope.nonCancellable(async () => {
              try {
                await browserOps.destroyBrowser(sessionId);
              } finally {
                if (onBrowserClose) {
                  await onBrowserClose({ browserSessionId: sessionId });
                }
              }
            });
          }

          if (destroySubagentSandboxes) {
            await destroySubagentSandboxes();
          }

          if (cleanupSubagentSnapshots) {
            await cleanupSubagentSnapshots();
          }

          if (destroySubagentBrowsers) {
            await destroySubagentBrowsers();
          }
        });
      }

      log.info('session ended', {
        agentName,
        threadId,
        exitReason,
        turns: stateManager.getTurns(),
        maxTurns,
        durationMs: Date.now() - sessionStartMs,
        usage: getSessionUsage(),
        ...(baseSnapshot && { hasBaseSnapshot: true }),
        ...(exitSnapshot && { hasExitSnapshot: true }),
      });

      if (onSessionExit) {
        onSessionExit({
          ...agentExecution,
          observability,
          ...(sandboxId && { sandboxId }),
          ...(exitSnapshot && { snapshot: exitSnapshot }),
          ...(browserSessionId && { browserSessionId }),
          threadId,
          ...(threadKey !== undefined && { threadKey }),
          ...(assistantMessageIds && { assistantMessageIds }),
          threadMode,
          ...(sourceThreadId && { sourceThreadId }),
          status: stateManager.getStatus(),
          exitReason,
          ...(threadAdapter && { threadAdapter }),
          usage: getSessionUsage(),
          ...(analysis && { analysis }),
          ...(analysisDeferred ? { analysisDeferred: true as const } : {}),
          ...(loadedMemory && {
            memory: {
              files: loadedMemory.files.map(({ id, path, version }) => ({
                id,
                path,
                version,
              })),
            },
          }),
        });
      }

      return {
        threadId,
        threadMode,
        ...(sourceThreadId && { sourceThreadId }),
        finalMessage,
        ...(answerText !== undefined && { answerText }),
        ...(output !== undefined && { output }),
        exitReason,
        status: stateManager.getStatus(),
        ...(threadAdapter && { threadAdapter }),
        usage: getSessionUsage(),
        ...(analysis && { analysis }),
        ...(analysisDeferred ? { analysisDeferred: true as const } : {}),
        sandboxId,
        ...(browserSessionId && { browserSessionId }),
        ...(baseSnapshot && { baseSnapshot }),
        ...(exitSnapshot && { snapshot: exitSnapshot }),
        undeliveredMessages: inbox
          .splice(0)
          .filter(({ ownTurns }) => ownTurns)
          .map(({ message, modelOnly }) => ({
            message,
            ...(modelOnly && { modelOnly }),
          })),
      };
    },
  };

  return {
    ...session,
    runSession: async (args) => {
      try {
        return await session.runSession(args);
      } catch (error) {
        const ownedSandboxId = sandboxInSetup;
        if (ownedSandboxId) {
          sandboxInSetup = undefined;
          await CancellationScope.nonCancellable(() =>
            destroyOwnedSandbox(ownedSandboxId),
          );
        }
        throw error;
      }
    },
  };
}
