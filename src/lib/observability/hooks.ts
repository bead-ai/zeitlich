import type {
  SessionEndHook,
  SessionStartHook,
  TurnCompleteHook,
} from '../hooks/types.ts';
import type { PostToolUseHook, ToolMap } from '../tool-router/types.ts';
import type { AgentObservabilityContext } from './context.ts';
import type { ZeitlichObservabilitySinks } from './sinks.ts';

import { proxySinks } from '@temporalio/workflow';

export interface ObservabilityHooks {
  onSessionStart: SessionStartHook;
  onSessionEnd: SessionEndHook;
  onTurnComplete: TurnCompleteHook;
  onPostToolUse: PostToolUseHook<ToolMap>;
}

/**
 * Creates session hooks that emit agent lifecycle events to
 * {@link ZeitlichObservabilitySinks}.
 *
 * The returned hooks call `proxySinks()` once and forward each event to
 * the `zeitlichMetrics` sink. If the sink is not registered on the Worker,
 * calls are silently dropped by the Temporal runtime.
 *
 * Combine with your own hooks using spread or {@link composeHooks}:
 *
 * ```typescript
 * const session = await createSession({
 *   hooks: {
 *     ...createObservabilityHooks("myAgent"),
 *     // additional hooks can be composed via composeHooks()
 *   },
 * });
 * ```
 *
 * @param agentName - Agent name attached to every emitted event
 */
export function createObservabilityHooks(
  agentName: string,
): ObservabilityHooks {
  const { zeitlichMetrics } = proxySinks<ZeitlichObservabilitySinks>();
  let sessionStartMs = Date.now();
  let observability: AgentObservabilityContext | undefined;
  let toolCalls = 0;

  return {
    onSessionStart: (ctx) => {
      sessionStartMs = Date.now();
      observability = ctx.observability;
      toolCalls = 0;
      zeitlichMetrics.sessionStarted({
        observability,
        agentName,
        threadId: ctx.threadId,
        metadata: ctx.metadata,
      });
    },

    onSessionEnd: (ctx) => {
      zeitlichMetrics.sessionEnded({
        observability,
        toolCalls,
        agentName,
        threadId: ctx.threadId,
        exitReason: ctx.exitReason,
        turns: ctx.turns,
        maxTurns: ctx.maxTurns,
        usage: ctx.usage,
        ownUsageByModel: ctx.ownUsageByModel,
        ...(ctx.contextTokens !== undefined && {
          contextTokens: ctx.contextTokens,
        }),
        durationMs: Date.now() - sessionStartMs,
        metadata: ctx.metadata,
      });
    },

    onTurnComplete: (ctx) => {
      zeitlichMetrics.turnCompleted({
        observability,
        agentName,
        threadId: ctx.threadId,
        turn: ctx.turn,
        toolCallCount: ctx.toolCallCount,
        ...(ctx.model && { model: ctx.model }),
        ...(ctx.usage && { usage: ctx.usage }),
      });
    },

    // Every tool call lands here exactly once, so this is the only emitter — a
    // failure hook emitting too would double-count the calls it recovers, and
    // miss the ones an earlier hook already recovered.
    onPostToolUse: (ctx) => {
      toolCalls++;
      zeitlichMetrics.toolExecuted({
        observability,
        agentName,
        toolName: ctx.toolCall.name,
        durationMs: ctx.durationMs,
        success: ctx.outcome === 'returned',
        threadId: ctx.threadId,
        turn: ctx.turn,
      });
    },
  };
}

/**
 * Compose multiple hook functions for the same lifecycle event into one.
 *
 * Each hook is called sequentially in order. Return values from
 * `onPreToolUse` / `onPostToolUseFailure` use the **last** non-undefined
 * result (later hooks can override earlier ones).
 *
 * @example
 * ```typescript
 * const obs = createObservabilityHooks("myAgent");
 * const hooks = {
 *   onSessionEnd: composeHooks(obs.onSessionEnd, myCustomEndHook),
 * };
 * ```
 */
export function composeHooks<TArgs extends unknown[], TReturn>(
  ...fns: ((...args: TArgs) => TReturn | Promise<TReturn>)[]
): (...args: TArgs) => Promise<TReturn> {
  return async (...args: TArgs): Promise<TReturn> => {
    let lastResult!: TReturn;
    for (const fn of fns) {
      lastResult = await fn(...args);
    }
    return lastResult;
  };
}
