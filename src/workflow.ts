/**
 * Workflow-safe exports for use in Temporal workflow code.
 *
 * Import from `zeitlich/workflow` in workflow files.
 * These exports have no external dependencies (no Redis, no LLM SDKs).
 *
 * @example
 * ```typescript
 * // In your workflow file
 * import { createSession, defineWorkflow, defineTool, bashTool } from 'zeitlich/workflow';
 * import { proxyAnthropicThreadOps } from 'zeitlich/adapters/thread/anthropic/workflow';
 * import { proxyVirtualFsOps } from 'zeitlich/workflow';
 * ```
 */

// Action log (opt-in, structured record of what a session and its subagents did)
export type {
  ActionLogAgent,
  ActionLogBundle,
  ActionLogConfig,
  ActionLogDescribe,
  ActionLogDescribeContext,
  ActionLogDescribeResult,
  ActionLogDraft,
  ActionLogEmit,
  ActionLogEnableOptions,
  ActionLogEntry,
  ActionLogItemConfig,
  ActionLogItemRules,
  ActionLogKind,
  ActionLogLifecycleKind,
  ActionLogPage,
  ActionLogQueryArgs,
  ActionLogRecording,
  ActionLogRelay,
  ActionLogRelayMode,
  ActionLogRelayPayload,
  ActionLogSnapshot,
  ActionLogStore,
  ActionLogSubagentStatus,
  ActionLogToolStatus,
  SubagentActionLogConfig,
  SubagentActionLogKind,
  ToolActionLogConfig,
  ToolActionLogKind,
} from './lib/action-log/index.ts';
export {
  ACTION_LOG_LIFECYCLE_KINDS,
  composeActionLogDescribe,
  createActionLogStore,
  DEFAULT_MAX_ACTION_LOG_ENTRIES,
  formatActionLogEntry,
  resolveActionLogRecording,
} from './lib/action-log/index.ts';
export type { AgentRunFacts } from './lib/agent-run.ts';
export { AGENT_STATUS_SEARCH_ATTRIBUTE } from './lib/agent-status.ts';
// Tools that report back after their call returns
export type {
  BackgroundToolLaunch,
  BackgroundToolStatus,
  BackgroundToolTask,
  RunInBackground,
  SettledBackgroundToolTask,
} from './lib/background-tool/background-tool.ts';
export { formatBackgroundToolNotification } from './lib/background-tool/background-tool.ts';
// Browser session types (workflow-safe — no activity-side code)
export type {
  BrowserConnection,
  BrowserCreateOptions,
  BrowserSession,
  BrowserSessionCreateResult,
  BrowserSessionOps,
  BrowserSessionProvider,
  PrefixedBrowserSessionOps,
} from './lib/browser/types.ts';
// Taking messages on a streaming run: one session per message, then the run ends
export {
  CONVERSATION_CLOSED_TAG,
  type Conversation,
  ConversationClosed,
  type ConversationConfig,
  type ConversationCustomState,
  type ConversationInput,
  type ConversationMessage,
  type ConversationOutcome,
  type ConversationRunOptions,
  type ConversationSendResult,
  type ConversationSession,
  type ConversationSessionFields,
  type ConversationState,
  type ConversationStopResult,
  type ConversationTurnMessage,
  createConversation,
} from './lib/conversation/index.ts';
// Session & message lifecycle hooks
export type {
  BeforeCompleteHook,
  BeforeCompleteHookContext,
  BeforeCompleteVerdict,
  HookErrorDecision,
  HookErrorPolicy,
  Hooks,
  PostHumanMessageAppendHook,
  PostHumanMessageAppendHookContext,
  PreHumanMessageAppendHook,
  PreHumanMessageAppendHookContext,
  SessionEndHook,
  SessionEndHookContext,
  SessionStartHook,
  SessionStartHookContext,
  TurnCompleteHook,
  TurnCompleteHookContext,
} from './lib/hooks/index.ts';
// Lifecycle types
export type {
  BrowserInit,
  BrowserShutdown,
  LineageInit,
  OpenedThread,
  SandboxInit,
  SandboxShutdown,
  SubagentSandboxShutdown,
  ThreadInit,
  ThreadMode,
  ThreadRegistry,
} from './lib/lifecycle.ts';
// Memory (workflow-safe leaf modules)
export {
  defaultMemoryBlock,
  defaultMemoryChanges,
} from './lib/memory/format.ts';
export { memoryNotice } from './lib/memory/notice.ts';
export { proxyMemoryOps } from './lib/memory/proxy.ts';
export type {
  MemoryChanges,
  MemoryConfig,
  MemoryFile,
  MemoryNoticeRecord,
  MemoryOps,
  MemorySet,
  PrefixedMemoryOps,
} from './lib/memory/types.ts';
// Model types
export type {
  AgentResponse,
  ModelInvoker,
  ModelInvokerConfig,
  RunAgentActivity,
} from './lib/model/index.ts';
// Model registry: every model's provider, routes, efforts and price
export {
  modelProviderForAdapter,
  runAgentScope,
} from './lib/model/provider.ts';
// Model proxy (workflow-safe proxy with LLM-optimised defaults)
export { proxyRunAgent, proxySidecar } from './lib/model/proxy.ts';
export type {
  AnthropicModelEntry,
  AnthropicModelRoute,
  GoogleModelEntry,
  ModelEntry,
  ModelId,
  OpenAiModelEntry,
} from './lib/model/registry.ts';
export {
  anthropicModel,
  isModelId,
  MODEL_PRICES,
  MODELS,
  modelEntry,
  openAiModel,
} from './lib/model/registry.ts';
export type {
  ModelChoice,
  ModelRoleDefinition,
  ModelRoleSettings,
  ModelRoles,
} from './lib/model/roles.ts';
export { defineModelRoles } from './lib/model/roles.ts';
export type {
  ModelEffortType,
  ModelProviderType,
  ModelSettingsType,
} from './lib/model/settings.ts';
export {
  ModelEffort,
  ModelProvider,
  ModelSettings,
} from './lib/model/settings.ts';
export type {
  AgentObservabilityContext,
  ObservabilityHooks,
  SessionEndedEvent,
  SessionStartedEvent,
  ToolExecutedEvent,
  TurnCompletedEvent,
  ZeitlichObservabilitySinks,
} from './lib/observability/index.ts';
// Observability
export {
  composeHooks,
  createObservabilityHooks,
  withSpan,
} from './lib/observability/index.ts';
export {
  type CostBreakdown,
  type CostEstimate,
  canonicalModelId,
  costBreakdown,
  estimateCost,
  type ModelPrice,
  type ModelPriceTable,
  type TokenTypeCost,
} from './lib/pricing.ts';
export * from './lib/prompt/index.ts';
// Generic managed-resource core (workflow-safe)
export type {
  ManagedResource,
  ResourceCapability,
  ResourceCreateOptions,
  ResourceLifecycleConfig,
  ResourceManagerHooks,
  ResourceNetworkConfig,
  ResourceSnapshot,
} from './lib/resource/index.ts';
export {
  ResourceNotFoundError,
  ResourceNotSupportedError,
} from './lib/resource/index.ts';
export * from './lib/run-map/index.ts';
// A run's text sealed in a tag for the model (workflow-safe leaf module)
export { runMessage } from './lib/run-message.ts';
export * from './lib/run-timeline/index.ts';
export type { SandboxUse } from './lib/sandbox/calls.ts';
export {
  defaultUnsyncedNotice,
  type SandboxSyncResult,
  type UnsyncedFile,
  type UnsyncedReason,
} from './lib/sandbox/sync-types.ts';
// Sandbox types (workflow-safe — no activity-side code)
export type {
  DirentEntry as SandboxDirentEntry,
  ExecOptions,
  ExecResult,
  FileStat as SandboxFileStat,
  PrefixedSandboxOps,
  Sandbox,
  SandboxCapabilities,
  SandboxCapability,
  SandboxCreateOptions,
  SandboxCreateResult,
  SandboxFileSystem,
  SandboxOps,
  SandboxProvider,
  SandboxSnapshot,
} from './lib/sandbox/types.ts';
export {
  SandboxNotFoundError,
  SandboxNotSupportedError,
} from './lib/sandbox/types.ts';
export type {
  AppendHumanMessageOptions,
  FileChangesConfig,
  ForkedThread,
  MessageDelivery,
  PrefixedThreadOps,
  ScopedPrefix,
  SendMessageOptions,
  SessionConfig,
  SessionRequiredCaps,
  SessionResult,
  SidecarConfig,
  StopOptions,
  ThreadOps,
  ZeitlichSession,
} from './lib/session/index.ts';
// Session
export { createSession } from './lib/session/index.ts';
export { publishRunGroup } from './lib/session/run-group.ts';
// The sidecar analyser (workflow-safe: prompts, the answer schema, the record)
export * from './lib/sidecar/index.ts';
export type { ReadSkillArgs } from './lib/skills/index.ts';
export {
  createReadSkillHandler,
  createReadSkillTool,
} from './lib/skills/index.ts';
export { parseSkillFile } from './lib/skills/parse.ts';
// Skills (types + workflow-safe utilities)
export type {
  Skill,
  SkillMetadata,
  SkillProvider,
} from './lib/skills/types.ts';
export type {
  AgentProgress,
  AgentState,
  AgentStateManager,
  JsonPrimitive,
  JsonSerializable,
  JsonValue,
  LoadedThreadState,
  LocalStateSelector,
  LocalStateSelectors,
  PersistedThreadState,
  StateUpdateResolver,
  StateUpdateResolvers,
} from './lib/state/index.ts';
// State management
export {
  AGENT_PROGRESS_QUERY,
  AGENT_STATE_QUERY,
  agentMessageUpdateName,
  appendedItems,
  createAgentStateManager,
  newItemsBy,
  registerNotStartedAgentState,
} from './lib/state/index.ts';
export {
  AGENT_STREAM_QUERY,
  AGENT_STREAM_TOPICS,
  type AgentStream,
  type AgentStreamClientOptions,
  type AgentStreamEntry,
  type AgentStreamHostTopic,
  type AgentStreamOptions,
  type AgentStreamPage,
  type AgentStreamQueryArgs,
  type AgentStreamRecord,
  type AgentStreamTopic,
  type AgentStreamTopicItems,
  agentStreamQuery,
  DEFAULT_MAX_THREAD_ITEM_CHARS,
  DEFAULT_STREAM_PAGE_LIMIT,
  MAX_STREAM_PAGE_CHARS,
  MAX_STREAM_PAGE_LIMIT,
  type ThreadStreamItem,
  type ThreadStreamMessage,
  type ThreadStreamRewind,
  type ThreadStreamRole,
} from './lib/stream/index.ts';
// Live stream (Temporal Workflow Streams) — enable with
// `defineStreamingWorkflow` or `createAgentStateManager({ stream })`, read
// with `createAgentStreamClient`
export {
  defineStreamingWorkflow,
  type StreamingRun,
  type StreamingWorkflow,
  type StreamingWorkflowConfig,
  type StreamingWorkflowHandler,
  type StreamingWorkflowInput,
} from './lib/stream/streaming-workflow.ts';
// Subagent support
export type {
  BackgroundSubagentStatus,
  BackgroundSubagentTask,
  ForkedSubagentArgs,
  SettledBackgroundSubagent,
  SubagentArgs,
  SubagentWaitArgs,
} from './lib/subagent/index.ts';
export {
  actionLogAppendSignal,
  createActionLogRelay,
  DEFAULT_SUBAGENT_WORKFLOW_RUN_TIMEOUT,
  defineForkedSubagentWorkflow,
  defineSubagent,
  defineSubagentWorkflow,
  formatSubagentNotification,
  LIVE_RELAY_BATCH_MAX_ENTRIES,
  ON_COMPLETE_BUNDLE_MAX_BYTES,
  ON_COMPLETE_BUNDLE_MAX_ENTRIES,
  resolveSubagentRelayMode,
  SUBAGENT_WAIT_TOOL_NAME,
} from './lib/subagent/index.ts';
// Subagent types
export type {
  SubagentChildWorkflowOptions,
  SubagentConfig,
  SubagentDefinition,
  SubagentFnResult,
  SubagentHandlerResponse,
  SubagentHooks,
  SubagentPrompt,
  SubagentRegistrationOptions,
  SubagentSandboxConfig,
  SubagentSessionInput,
  SubagentSessionInputFor,
  SubagentWorkflow,
  SubagentWorkflowInput,
} from './lib/subagent/types.ts';
// Thread utilities
export { getShortId } from './lib/thread/id.ts';
export {
  getThreadListKey,
  getThreadMetaKey,
  LEGACY_META_MARKER,
  THREAD_TTL_SECONDS,
} from './lib/thread/keys.ts';
export {
  type AgentExecution,
  type ExecutionHandle,
  forkTurnsFrom,
  MAX_LINEAGE_WRITERS,
  mergeLineage,
  sameLineage,
  type ThreadLineage,
  type ThreadLineageSource,
  type ThreadLineageWriter,
} from './lib/thread/lineage.ts';
export {
  type ModelOnly,
  modelOnly,
  modelOnlyBlocks,
} from './lib/thread/model-only.ts';
export {
  type RequestPrefix,
  type RequestPrefixes,
  requestPrefixFingerprint,
} from './lib/thread/request-prefix.ts';
export type {
  ActivityToolHandler,
  // Other
  AppendToolResultFn,
  InferToolResults,
  ParsedToolCall,
  ParsedToolCallUnion,
  PostToolUseFailureHook,
  PostToolUseFailureHookContext,
  PostToolUseFailureHookResult,
  PostToolUseHook,
  PostToolUseHookContext,
  PostToolUseSuccessHook,
  PostToolUseSuccessHookContext,
  PostToolUseSuccessHookResult,
  // Tool hook types
  PreToolUseHook,
  PreToolUseHookContext,
  PreToolUseHookResult,
  ProcessToolCallsContext,
  ProcessToolCallsResult,
  RawToolCall,
  RefreshFileTreeOption,
  RewindSignal,
  RouterContext,
  // Result types
  ToolArgs,
  ToolCallOutcome,
  ToolCallResult,
  ToolCallResultUnion,
  // Tool definition types
  ToolDefinition,
  // Handler types
  ToolHandler,
  ToolHandlerResponse,
  ToolHooks,
  ToolMap,
  ToolNames,
  ToolResult,
  // Router types
  ToolRouter,
  ToolRouterHooks,
  ToolWithHandler,
} from './lib/tool-router/index.ts';
// Tool router (includes registry functionality)
export {
  createToolRouter,
  defineTool,
  hasNoOtherToolCalls,
  STOPPED_CALL_REASON,
} from './lib/tool-router/index.ts';
// Core types
export type {
  AgentBrowserSessionEntry,
  AgentBrowserSessionStatus,
  AgentConfig,
  AgentFile,
  // Agent types
  AgentStatus,
  BaseAgentState,
  ModelRoute,
  RunAgentConfig,
  SerializableToolDefinition,
  SessionExitReason,
  SessionUsage,
  TaskStatus,
  TokenCounts,
  TokenUsage,
  ToolResultConfig,
  UsageByModel,
  WorkflowTask,
} from './lib/types.ts';
export { isTerminalStatus, UNKNOWN_MODEL } from './lib/types.ts';
export {
  addUsageByModel,
  contextTokens,
  sessionTokenUsage,
} from './lib/usage.ts';
// Virtual filesystem (workflow-safe — imported from leaf modules to avoid
// pulling activity-side code like VirtualFileSystem).
export type {
  FileNoticeRecord,
  FileTreeChanges,
  FileTreeSnapshotEntry,
  FileWrites,
  MovedFileEntry,
} from './lib/virtual-fs/changes.ts';
export {
  diffFileTrees,
  formatFileTreeChanges,
} from './lib/virtual-fs/changes.ts';
export { proxyVirtualFsOps } from './lib/virtual-fs/proxy.ts';
export type {
  FileTreeAccessor,
  MatchFilePathsResult,
} from './lib/virtual-fs/queries.ts';
export {
  filesWithMimeType,
  hasDirectory,
  hasFileWithMimeType,
  matchFilePaths,
  normalizeVirtualPath,
} from './lib/virtual-fs/queries.ts';
export { formatVirtualFileTree } from './lib/virtual-fs/tree.ts';
export type {
  FileEntry,
  FileEntryMetadata,
  FileResolver,
  PrefixedVirtualFsOps,
  VirtualFileTree,
  VirtualFsOps,
  VirtualFsState,
} from './lib/virtual-fs/types.ts';
export type {
  WorkflowConfig,
  WorkflowInput,
  WorkflowSessionInput,
} from './lib/workflow.ts';
export { defineWorkflow } from './lib/workflow.ts';
export { createAskUserQuestionHandler } from './tools/ask-user-question/handler.ts';
export {
  type AskUserQuestionArgs,
  askUserQuestionTool,
} from './tools/ask-user-question/tool.ts';
export {
  type BashArgs,
  bashTool,
  createBashToolDescription,
} from './tools/bash/tool.ts';
export {
  editTool,
  type FileEditArgs,
  type FileMultiEditArgs,
  multiEditTool,
} from './tools/edit/tool.ts';
export { type GlobArgs, globTool } from './tools/glob/tool.ts';
export { type GrepArgs, grepTool } from './tools/grep/tool.ts';
export { type FileReadArgs, readFileTool } from './tools/read-file/tool.ts';
export { createTaskCreateHandler } from './tools/task-create/handler.ts';
// Workflow task tools (state-only, no activities needed)
export {
  type TaskCreateArgs,
  taskCreateTool,
} from './tools/task-create/tool.ts';
export { createTaskGetHandler } from './tools/task-get/handler.ts';
export { type TaskGetArgs, taskGetTool } from './tools/task-get/tool.ts';
export { createTaskListHandler } from './tools/task-list/handler.ts';
export { type TaskListArgs, taskListTool } from './tools/task-list/tool.ts';
export { createTaskUpdateHandler } from './tools/task-update/handler.ts';
export {
  type TaskUpdateArgs,
  taskUpdateTool,
} from './tools/task-update/tool.ts';
export type { FileWriteArgs } from './tools/write-file/tool.ts';
export { writeFileTool } from './tools/write-file/tool.ts';
