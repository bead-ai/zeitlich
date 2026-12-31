import type { AgentStatus } from '../shared/temporal.ts';

import type { ModelSettingsType } from './model/settings.ts';
import type { AgentObservabilityContext } from './observability/context.ts';
import type { JsonValue } from './state/types.ts';
import type { FileEntry } from './virtual-fs/types.ts';

export type { AgentStatus } from '../shared/temporal.ts';

/**
 * Base state that all agents must have
 */
export interface BaseAgentState {
  tools: SerializableToolDefinition[];
  status: AgentStatus;
  version: number;
  turns: number;
  tasks: Map<string, WorkflowTask>;
  browserSessions: AgentBrowserSessionEntry[];
  /** The virtual filesystem's tree and resolver context, when the session has one. */
  fileTree?: FileEntry[];
  virtualFsCtx?: unknown;
  systemPrompt?: unknown;
  /** JSON Schema the final answer must match, when the session asks for one. */
  outputFormat?: Record<string, unknown>;
}

export type ModelRequestState = Pick<
  BaseAgentState,
  'tools' | 'systemPrompt' | 'outputFormat'
>;

/**
 * File representation for agent workflows
 */
export interface AgentFile {
  /** Database/S3 file ID */
  id: string;
  /** Virtual path for agent (e.g., "evidence/invoice.pdf") */
  path: string;
  /** Original filename */
  filename: string;
  /** Generic description for prompt */
  description?: string;
  /** MIME type of the file */
  mimeType?: string;
}

/**
 * Token counts of one or more model calls. The bundled adapters normalize
 * every provider to these meanings, so input, output and the two cache counts
 * are disjoint and add up to what was billed.
 *
 * A type alias, not an interface: callers persist it through schemas that keep
 * unknown counters (`passthrough`), and only an alias fits their index
 * signature.
 */
// A type alias: an interface is not assignable to a type with an index signature.
export type TokenCounts = {
  /** Input billed at the full rate: never includes cache reads or writes. */
  inputTokens?: number;
  /** All output, reasoning included. */
  outputTokens?: number;
  /** Input written to the provider's prompt cache. */
  cachedWriteTokens?: number;
  /**
   * The part of `cachedWriteTokens` written with Anthropic's 1-hour TTL,
   * which is priced above the default 5-minute one.
   */
  cachedWrite1hTokens?: number;
  /** Input read from the provider's prompt cache. */
  cachedReadTokens?: number;
  /** The part of `outputTokens` spent on reasoning. */
  reasonTokens?: number;
};

/**
 * Token counts keyed by the model that spent them, as `<provider>:<model>`
 * (e.g. `bedrock:global.anthropic.claude-sonnet-4-6`). Calls whose invoker
 * names no model land under {@link UNKNOWN_MODEL}.
 */
export type UsageByModel = Record<string, TokenCounts>;

export interface TokenUsage extends TokenCounts {
  /**
   * The same counts split per model; the fields above are their sum. Set on
   * usage aggregated across calls (a session's, a subagent's), absent on a
   * single model call's.
   */
  byModel?: UsageByModel;
  /**
   * One call's prompt length, when input plus the cache counts would overstate
   * it: a Gemini call reads the cache it creates, and an Anthropic call's
   * counts include the compaction that shortened its prompt. Aggregates never
   * carry it.
   */
  promptTokens?: number;
}

/** The {@link UsageByModel} key for usage whose model was not reported. */
export const UNKNOWN_MODEL = 'unknown';

/**
 * A session's usage as the state manager reports it. The totals and
 * `byModel` include every subagent's usage; `ownByModel` holds only what this
 * agent spent itself, so summing it across agent runs counts nothing twice.
 */
export interface SessionUsage {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCachedWriteTokens: number;
  totalCachedWrite1hTokens: number;
  totalCachedReadTokens: number;
  totalReasonTokens: number;
  turns: number;
  byModel: UsageByModel;
  ownByModel: UsageByModel;
  /**
   * Thread length: the prompt the session's last model call sent, system
   * prompt and tools included. Not summed over turns, unlike the totals.
   */
  contextTokens?: number;
  /**
   * What `byModel` cost at the session's prices, when it has some. Models the
   * prices leave out are listed in `unpricedModels` and add nothing.
   */
  estimatedCostUsd?: number;
  unpricedModels?: string[];
}

/**
 * Configuration for a Zeitlich agent
 */
export interface AgentConfig {
  /** The name of the agent, should be unique within the workflows, ideally Pascal Case */
  agentName: string;
  /** Description, used for sub agents */
  description?: string;
}

/**
 * A JSON-serializable tool definition for state storage.
 * Uses a plain JSON Schema object instead of a live Zod instance,
 * so it survives Temporal serialization without losing constraints (min, max, etc.).
 */
export interface SerializableToolDefinition {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  strict?: boolean;
  max_uses?: number;
}

/**
 * Which of an invoker's routes serves a thread's model calls. Chosen on the
 * thread's first call and fixed from then on, so the provider-side prompt
 * cache is never split across routes. `primary` is the invoker's own route;
 * any other value names one of a fallback invoker's fallbacks.
 */
export type ModelRoute = 'primary' | (string & {});

/**
 * Configuration passed to runAgent activity
 */
export interface RunAgentConfig extends AgentConfig {
  observability?: AgentObservabilityContext;
  /** The thread ID to use for the session */
  threadId: string;
  /** Redis key suffix for thread storage. Defaults to 'messages'. */
  threadKey?: string;
  /** Metadata for the session */
  metadata?: Record<string, unknown>;
  /**
   * The id under which the assistant message produced by this call will
   * be appended. The activity truncates the thread from this id on
   * entry (no-op on the first attempt) so that:
   *
   * - Rewind retries can reuse the same id and the previous (bad)
   *   assistant + its tool results are wiped before the retry LLM call.
   * - Resetting the Temporal workflow to this activity restores the
   *   pre-call thread state: replay re-truncates, re-invokes, and
   *   appends under the same id.
   */
  assistantMessageId: string;
  /**
   * The route this thread is fixed to. Undefined until the thread's first
   * call has succeeded, which is the only call a fallback invoker may move
   * off the primary route.
   */
  modelRoute?: ModelRoute;
  /**
   * Subagents or tool calls sent to the background are still at work as this
   * call is made, so the session may wait on them before its next one.
   */
  backgroundPending?: true;
  /** The session's `modelSettings`, for an invoker that picks its model by them. */
  modelSettings?: ModelSettingsType;
}

/**
 * Configuration for appending a tool result
 */
export interface ToolResultConfig {
  threadId: string;
  /** Redis key suffix for thread storage. Defaults to 'messages'. */
  threadKey?: string;
  toolCallId: string;
  /** The name of the tool that produced this result */
  toolName: string;
  /** Content for the tool result — string, object, or array. The adapter converts to its SDK-native format. */
  content: JsonValue;
  /** Text the model reads before `content` (e.g. a file-change notice). */
  prefix?: string;
  /** Replace the existing message with this id, preserving its position. */
  overwrite?: boolean;
  /** ISO-8601 UTC timestamp to store on the tool result envelope. */
  createdAt?: string;
}

/**
 * Status of a workflow task
 */
export type TaskStatus = 'pending' | 'in_progress' | 'completed';

/**
 * A task managed within a workflow for tracking work items
 */
export interface WorkflowTask {
  /** Unique task identifier */
  id: string;
  /** Brief, actionable title in imperative form */
  subject: string;
  /** Detailed description of what needs to be done */
  description: string;
  /** Present continuous form shown in spinner when in_progress */
  activeForm: string;
  /** Current status of the task */
  status: TaskStatus;
  /** Arbitrary key-value pairs for tracking */
  metadata: Record<string, string>;
  /** IDs of tasks that must complete before this one can start */
  blockedBy: string[];
  /** IDs of tasks that are waiting for this one to complete */
  blocks: string[];
}

/**
 * Lifecycle of a browser session as reported to an agent's state — distinct
 * from the underlying cloud browser session's own lifecycle (which the
 * reporting subagent owns and tears down independently).
 *
 * `idle` applies only to `init: "once-per-key"` browser sessions (see
 * `SubagentBrowserConfig`): the session is still open (and, for providers
 * that support it, still logged in) but no subagent call is currently
 * driving it, distinguishing "parked open" from `live` (actively driven)
 * and `closed` (torn down).
 */
export type AgentBrowserSessionStatus =
  'connecting' | 'live' | 'idle' | 'closed';

/**
 * A browser session a subagent opened while working on an agent's behalf,
 * reported into the parent's bounded `browserSessions` list so a live view
 * can be rendered from the parent's own `getAgentState` query — the child
 * that actually owns the session is otherwise unqueryable while blocking the
 * parent's named-tool call. Read live; never persisted across runs.
 */
export interface AgentBrowserSessionEntry {
  /** The cloud browser session id (e.g. AgentCore's `browserSessionId`), stable for the life of one session. */
  browserSessionId: string;
  status: AgentBrowserSessionStatus;
  /** Human-readable label for the session, e.g. the target system's name. */
  label: string;
  /** Latest action narration, e.g. "Searching for “Q3 report”…". Null when nothing has happened yet. */
  currentAction: string | null;
  /**
   * Opaque grouping key the reporting agent chooses (e.g. a target system
   * id) — set for `init: "once-per-key"` browser sessions so a caller can
   * group/tab sessions by the key they were reused under, independent of
   * `browserSessionId` (which changes across sessions). Zeitlich never
   * interprets this value; it is a passthrough for the caller's domain.
   */
  key?: string;
}

/**
 * Exit reasons for session termination
 */
export type SessionExitReason =
  | 'completed'
  | 'max_turns'
  | 'waiting_for_input'
  | 'budget_exceeded'
  | 'failed'
  | 'cancelled';

/**
 * Helper to check if status is terminal
 */
export function isTerminalStatus(status: AgentStatus): boolean {
  return (
    status === 'COMPLETED' || status === 'FAILED' || status === 'CANCELLED'
  );
}
