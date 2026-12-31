/**
 * Activity-side exports for use in Temporal activity code and worker setup.
 *
 * Import from `zeitlich` in activity files and worker setup.
 * For Anthropic-specific adapters (model invoker, thread manager, adapter),
 * import from `zeitlich/adapters/thread/anthropic`.
 * For workflow code, use `zeitlich/workflow` instead.
 *
 * @example
 * ```typescript
 * // In your activities file
 * import {
 *   SandboxManager,
 *   withSandbox,
 *   bashHandler,
 *   editHandler,
 *   toTree,
 * } from 'zeitlich';
 *
 * // Sandbox adapter — implement `SandboxProvider` for your own backend
 * import { MySandboxProvider } from './my-sandbox-provider.ts';
 *
 * // Anthropic adapter
 * import { createAnthropicAdapter } from 'zeitlich/adapters/thread/anthropic';
 * ```
 */

// Activity-side wrappers (requires Temporal client)
export {
  createRunAgentActivity,
  createSidecarActivity,
  getActivityContext,
  queryParentWorkflowState,
  recordBilledUsage,
  withParentWorkflowState,
} from './lib/activity.ts';
export type { AgentStateContext } from './lib/activity.ts';
export { addAnalysisUsage, addSubagentAnalysisUsage } from './lib/agent-run.ts';
export type { BrowserSessionManagerHooks } from './lib/browser/manager.ts';
// Browser session (activity-side: manager)
export { BrowserSessionManager } from './lib/browser/manager.ts';
// Memory (activity-side)
export { createMemoryActivities } from './lib/memory/activities.ts';
// Model invoker contract (framework-agnostic)
export type {
  FallbackModelInvokerConfig,
  ModelFallback,
} from './lib/model/index.ts';
export {
  createFallbackModelInvoker,
  createModelSettingsInvoker,
} from './lib/model/index.ts';
export type {
  SidecarActivity,
  SidecarActivityInput,
  SidecarInvoker,
  SidecarRequest,
  SidecarResponse,
} from './lib/model/sidecar.ts';
// One prompt in, one answer out, for tools that run outside Temporal
export type {
  TextModel,
  TextModelRequest,
  TextModelResponse,
} from './lib/model/text-model.ts';
// Run groups: a conversation's threads and executions, read back (the MCP
// tools over them are in `zeitlich/inspect`)
export { groupFromLineage } from './lib/run-inspect/group.ts';
export {
  type RunItemTrails,
  traceRunGroupItems,
} from './lib/run-inspect/item-trail.ts';
export {
  createMemoryRunGroupCache,
  createRunGroupLocator,
} from './lib/run-inspect/locator.ts';
export {
  createMemberTimelineReader,
  type MemberTimelineReaderDeps,
  readMemberThread,
} from './lib/run-inspect/timelines.ts';
export {
  createRunInspectTools,
  type RunInspectResult,
  type RunInspectTool,
  type RunInspectToolDefinition,
  runInspectToolDefinitions,
} from './lib/run-inspect/tools.ts';
export type {
  MemberTimeline,
  MemberTimelineReader,
  RunGroup,
  RunGroupCache,
  RunGroupCoverage,
  RunGroupLocated,
  RunGroupLocator,
  RunGroupLocatorDeps,
  RunGroupMember,
  RunGroupNode,
  RunGroupQuery,
  RunInspectDeps,
} from './lib/run-inspect/types.ts';
// Reading what a finished agent run left behind (needs a Temporal client)
export {
  type AgentRunActionLogSource,
  type AgentRunRecord,
  type AgentRunThread,
  type AgentThreadRef,
  createReadGate,
  findAgentThreads,
  type ReadAgentRunOptions,
  type ReadGate,
  type ReadThreadSnapshotOptions,
  type ReadThreadSnapshotResult,
  readAgentRun,
  readHotThreadSnapshot,
  readThreadSnapshot,
  scopeReadGate,
} from './lib/run-reader/index.ts';
export {
  createMemoryLruCache,
  createMemoryRunTimelineCache,
  type MemoryLruCache,
  type RunTimelineCache,
} from './lib/run-timeline/cache.ts';
export { builtinTranscriptReaders } from './lib/run-timeline/readers.ts';
// Sandbox (activity-side)
export {
  copyStoredIntoSandbox,
  createSandboxSyncActivity,
  markSandboxStaged,
  markStoredInSandbox,
  type SandboxSyncActivityConfig,
} from './lib/sandbox/files.ts';
export type {
  PreCreateHookResult,
  SandboxManagerHooks,
} from './lib/sandbox/manager.ts';
export { SandboxManager } from './lib/sandbox/manager.ts';
export type {
  SandboxSyncResult,
  UnsyncedFile,
  UnsyncedReason,
} from './lib/sandbox/sync-types.ts';
// Node.js filesystem adapter (activity-side)
export { NodeFsSandboxFileSystem } from './lib/sandbox/node-fs.ts';
export { toTree } from './lib/sandbox/tree.ts';
// Skills (activity-side: reads a sandbox filesystem)
export { FileSystemSkillProvider } from './lib/skills/fs-provider.ts';
export { itemKey } from './lib/sidecar/items.ts';
// The sidecar's final call made after the run, from its stored thread
export {
  type AnalyseRecordedRunInput,
  type AnalyseRecordedRunResult,
  analyseRecordedRun,
  checkRecordedRun,
  MAX_REQUESTED_INSTRUCTIONS_CHARS,
  type PostRunFacts,
  type RecordedRunRefusal,
} from './lib/sidecar/post-run.ts';
// Recorded runs, as a host that stores `onRunComplete` serves them back
export {
  readFindingRefs,
  readRunAnalysis,
  readRunResult,
} from './lib/sidecar/stored-refs.ts';
export { aggregateThinking } from './lib/sidecar/thinking.ts';
export type {
  RunAnalysis,
  RunAnalysisSummary,
  RunFindingSeverity,
  RunIndex,
  RunIndexHit,
  RunIndexQuery,
  RunThinkingAggregate,
  RunThinkingBreakdown,
} from './lib/sidecar/types.ts';
// Live stream reader (needs a Temporal client; not workflow-safe)
export {
  type AgentStreamClient,
  AgentStreamSnapshotIncompleteError,
  createAgentStreamClient,
} from './lib/stream/client.ts';
export type {
  ApplySnapshotConfig,
  BaseThreadManager,
  ClearHotTierConfig,
  ColdThreadStore,
  EncodeSnapshotConfig,
  FlushOptions,
  ProviderThreadManager,
  ResolveThreadAdapterConfig,
  S3ColdStoreConfig,
  S3LikeClient,
  ThreadManagerConfig,
  ThreadRedis,
  ThreadSnapshot,
  TieredThreadManager,
  TieredThreadManagerConfig,
} from './lib/thread/index.ts';
// Thread manager (generic, framework-agnostic)
export {
  applySnapshot,
  clearHotTier,
  createS3ColdStore,
  createThreadManager,
  createTieredThreadManager,
  encodeSnapshot,
  getThreadMessageDedupKey,
  getThreadStateKey,
  resolveThreadAdapter,
  type ThreadAnalysisWrite,
  withLock,
  withThreadLock,
  withThreadRunAnalysis,
  writeHotThreadRunAnalysis,
} from './lib/thread/index.ts';
// Activity-side handler wrappers
export {
  appendToCallerThread,
  type ToolResultAppender,
  type ToolResultSink,
  withAutoAppend,
} from './lib/tool-router/auto-append.ts';
export type {
  BrowserContext,
  SandboxContext,
  WithBrowserOptions,
  WithSandboxOptions,
} from './lib/tool-router/index.ts';
export { withBrowser, withSandbox } from './lib/tool-router/index.ts';
export {
  bindVirtualFs,
  type VirtualFsBinding,
} from './lib/virtual-fs/bind-virtual-fs.ts';
// Virtual filesystem (activity-side)
export { VirtualFileSystem } from './lib/virtual-fs/filesystem.ts';
export { createVirtualFsActivities } from './lib/virtual-fs/manager.ts';
export type { VirtualFsContext } from './lib/virtual-fs/types.ts';
// Tool handlers (activity implementations): wrap the sandbox ones with
// `withSandbox(manager, handler)` at registration time
export { bashHandler } from './tools/bash/handler.ts';
export { editHandler, multiEditHandler } from './tools/edit/handler.ts';
export { type GlobResult, globHandler } from './tools/glob/handler.ts';
export {
  type ReadFileResult,
  readFileHandler,
} from './tools/read-file/handler.ts';
export {
  type WriteFileResult,
  writeFileHandler,
} from './tools/write-file/handler.ts';
// Metrics: nothing is emitted until a client is set
export { type MetricsClient, setMetricsClient } from './shared/metrics.ts';
// Re-export all workflow-safe exports for convenience
// (Activities can use these too)
export * from './workflow.ts';
