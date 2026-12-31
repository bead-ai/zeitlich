import type { AgentObservabilityContext } from '../observability/context.ts';
import type { RawToolCall } from '../tool-router/types.ts';
import type {
  ModelRequestState,
  ModelRoute,
  RunAgentConfig,
  TokenUsage,
  UsageByModel,
} from '../types.ts';
import type { ModelSettingsType } from './settings.ts';

/**
 * Agent response from LLM invocation
 */
export interface AgentResponse<M = unknown> {
  message: M;
  /**
   * The answer's text, joined across its text parts. Set by invokers so the
   * session can read a final answer without knowing the provider's shape.
   */
  text?: string;
  /** True when the invoker saved the response inside the model activity. */
  resultAppended?: boolean;
  /** ISO-8601 UTC timestamp saved on the response, when `resultAppended` is true. */
  createdAt?: string;
  rawToolCalls: RawToolCall[];
  /** This call's usage, in the normalized {@link TokenUsage} meanings. */
  usage?: TokenUsage;
  /**
   * The model that served this call, as `<provider>:<model>`, which keys it
   * in the session's per-model usage. Missing reads as `unknown`.
   */
  model?: string;
  /**
   * Usage of earlier attempts of this call that the provider billed but that
   * failed anyway (a refusal, a save that failed after the model answered),
   * per model. Set by `createRunAgentActivity` from what the invoker passed
   * to `recordBilledUsage`.
   */
  failedAttemptUsage?: UsageByModel;
  /**
   * The route that served this call. Only a fallback invoker sets it; the
   * session reads a missing value as `primary`.
   */
  modelRoute?: ModelRoute;
}

/**
 * Type signature for workflow-specific runAgent activity
 */
export type RunAgentActivity<M = unknown> = (
  config: RunAgentConfig,
) => Promise<AgentResponse<M>>;

/**
 * Configuration passed to a ModelInvoker. `state` carries only the tools,
 * system prompt and output format; custom state is not sent.
 */
export interface ModelInvokerConfig {
  observability?: AgentObservabilityContext;
  threadId: string;
  /** Redis key suffix for thread storage. Defaults to 'messages'. */
  threadKey?: string;
  agentName: string;
  state: ModelRequestState;
  metadata?: Record<string, unknown>;
  /**
   * The id the assistant message produced by this call will be stored
   * under. Invokers truncate the thread from this id on entry so that
   * rewind retries and Temporal workflow resets restore the pre-call
   * state before re-invoking the LLM. See {@link RunAgentConfig}.
   */
  assistantMessageId: string;
  /** The route the thread is fixed to. See {@link RunAgentConfig}. */
  modelRoute?: ModelRoute;
  /** Background work is still running. See {@link RunAgentConfig}. */
  backgroundPending?: true;
  /** See {@link RunAgentConfig}. */
  modelSettings?: ModelSettingsType;
}

/**
 * Generic model invocation contract.
 * Implementations load the thread, call the LLM, and return a normalised
 * AgentResponse. Bundled adapters save before returning and set
 * `resultAppended`; custom invokers may leave persistence to the session.
 *
 * Framework adapters (e.g. `zeitlich/adapters/thread/anthropic`) provide
 * concrete implementations of this type.
 */
export type ModelInvoker<M = unknown> = (
  config: ModelInvokerConfig,
) => Promise<AgentResponse<M>>;
