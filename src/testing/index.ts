/**
 * Test support for agents built on zeitlich: run a production agent workflow
 * on a real Temporal test server with the model scripted, thread storage in
 * memory, and the sandbox and virtual filesystem faked under the activity
 * names the workflow already proxies.
 *
 * Import from `zeitlich/testing` in test files only. Activities the
 * test does not register are not stubbed: Temporal fails the run naming the
 * missing activity.
 */

export {
  type AgentTestEnvironment,
  type AgentTestEnvironmentOptions,
  type AgentTestStartOptions,
  type AgentTestWorker,
  type AgentTestWorkerOptions,
  createAgentTestEnvironment,
  createLocalTestWorkflowEnvironment,
  type SearchAttributeType,
  type WorkflowHistory,
} from './harness.ts';
export type {
  InMemoryCaps,
  InMemorySandboxOptions,
} from './in-memory-sandbox.ts';
export {
  type AnthropicMessage,
  anthropicMessage,
  type ScriptedContent,
  type ScriptedToolCall,
} from './messages.ts';
export { coldStoreFromRecorder } from './run-timeline.ts';
export {
  createInMemorySandboxes,
  type InMemorySandboxes,
  type InMemorySandboxesOptions,
} from './sandboxes.ts';
export {
  createScriptedModel,
  SCRIPT_EXHAUSTED_TYPE,
  type ScriptedModel,
  type ScriptedModelCall,
  type ScriptedModelContext,
  type ScriptedModelOptions,
  type ScriptedResponder,
  type ScriptedTurn,
} from './scripted-model.ts';
export {
  createScriptedSidecar,
  type ScriptedSidecar,
  type ScriptedSidecarAnswer,
  type ScriptedSidecarCall,
  type ScriptedSidecarContext,
  type ScriptedSidecarOptions,
  type ScriptedSidecarResponder,
} from './scripted-sidecar.ts';
export {
  queryActionLog,
  queryAgentState,
  type WaitForAgentStateOptions,
  waitForAgentState,
} from './state.ts';
export {
  createThreadRecorder,
  type ThreadOpCall,
  type ThreadRecorder,
  type ThreadRecorderOptions,
  type ThreadTranscript,
  type TranscriptEntry,
} from './thread-recorder.ts';
export {
  createStaticVirtualFs,
  fileEntryId,
  type StaticVirtualFs,
  type StaticVirtualFsOptions,
} from './virtual-fs.ts';
