import type { AgentObservabilityContext } from '../observability/context.ts';
import type { ToolMap, ToolRouterHooks } from '../tool-router/types.ts';
import type { SessionExitReason, TokenUsage, UsageByModel } from '../types.ts';

// ============================================================================
// Session Lifecycle Hooks
// ============================================================================

/**
 * Context for SessionStart hook - called when session begins
 */
export interface SessionStartHookContext {
  observability?: AgentObservabilityContext;
  threadId: string;
  agentName: string;
  metadata: Record<string, unknown>;
}

/**
 * SessionStart hook - called when session begins
 */
export type SessionStartHook = (
  ctx: SessionStartHookContext,
) => void | Promise<void>;

/**
 * Context for SessionEnd hook - called when session ends
 */
export interface SessionEndHookContext {
  observability?: AgentObservabilityContext;
  threadId: string;
  agentName: string;
  exitReason: SessionExitReason;
  turns: number;
  maxTurns: number;
  /** This session's usage, subagents included. */
  usage: TokenUsage;
  /** The part of `usage` this agent spent itself, per model. */
  ownUsageByModel: UsageByModel;
  /** Thread length at the session's last model call, in tokens. */
  contextTokens?: number;
  metadata: Record<string, unknown>;
}

/**
 * SessionEnd hook - called when session ends
 */
export type SessionEndHook = (
  ctx: SessionEndHookContext,
) => void | Promise<void>;

/**
 * Context for TurnComplete hook - called after each agent turn commits
 * (i.e. once per model invocation, excluding rewound turns)
 */
export interface TurnCompleteHookContext {
  threadId: string;
  agentName: string;
  /** 1-based turn number that just completed */
  turn: number;
  /** Number of tool calls the model requested this turn */
  toolCallCount: number;
  /** The model that served this turn, as `<provider>:<model>`, if reported */
  model?: string;
  /** Token usage reported by the model for this turn, if available */
  usage?: TokenUsage;
}

/**
 * TurnComplete hook - called after each agent turn commits
 */
export type TurnCompleteHook = (
  ctx: TurnCompleteHookContext,
) => void | Promise<void>;

// ============================================================================
// Message Lifecycle Hooks
// ============================================================================

/**
 * Context for PreHumanMessageAppend hook - called before each human message is appended to the thread
 */
export interface PreHumanMessageAppendHookContext<TContent = unknown> {
  message: TContent;
  threadId: string;
}

/**
 * PreHumanMessageAppend hook - called before each human message is appended to the thread
 */
export type PreHumanMessageAppendHook<TContent = unknown> = (
  ctx: PreHumanMessageAppendHookContext<TContent>,
) => void | Promise<void>;

/**
 * Context for PostHumanMessageAppend hook - called after each human message is appended to the thread
 */
export interface PostHumanMessageAppendHookContext<TContent = unknown> {
  message: TContent;
  threadId: string;
}

/**
 * PostHumanMessageAppend hook - called after each human message is appended to the thread
 */
export type PostHumanMessageAppendHook<TContent = unknown> = (
  ctx: PostHumanMessageAppendHookContext<TContent>,
) => void | Promise<void>;

// ============================================================================
// Combined Hooks Interface
// ============================================================================

/**
 * Full hooks interface for a session — combines tool execution hooks
 * (consumed by the router) with session/message lifecycle hooks
 * (consumed directly by the session).
 */
export interface Hooks<
  T extends ToolMap,
  TResult = unknown,
  TContent = unknown,
> extends ToolRouterHooks<T, TResult> {
  /** Called before each human message is appended to the thread */
  onPreHumanMessageAppend?: PreHumanMessageAppendHook<TContent>;
  /** Called after each human message is appended to the thread */
  onPostHumanMessageAppend?: PostHumanMessageAppendHook<TContent>;
  /** Called when session starts */
  onSessionStart?: SessionStartHook;
  /** Called when session ends */
  onSessionEnd?: SessionEndHook;
  /** Called after each agent turn commits (excludes rewound turns) */
  onTurnComplete?: TurnCompleteHook;
  /**
   * Called when the model has answered without calling a tool, before the
   * session completes. Returning `continueWith` sends that message instead,
   * and the session carries on; `maxTurns` still bounds it. Not called once
   * the session has been stopped.
   */
  onBeforeComplete?: BeforeCompleteHook;
}

export interface BeforeCompleteHookContext {
  threadId: string;
  agentName: string;
  turn: number;
  finalMessage: unknown;
  /** The answer parsed by the session's `outputSchema`, when it has one. */
  output?: unknown;
}

export interface BeforeCompleteVerdict {
  /** Sent to the model instead of completing. */
  continueWith?: string;
}

export type BeforeCompleteHook = (
  ctx: BeforeCompleteHookContext,
) =>
  | void
  | BeforeCompleteVerdict
  | PromiseLike<void>
  | Promise<BeforeCompleteVerdict | undefined>;
