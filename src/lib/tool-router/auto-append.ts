import { getActivityContext } from '../activity.ts';
import type { JsonValue } from '../state/types.ts';
import type { ToolResultConfig } from '../types.ts';
import type { ActivityToolHandler, RouterContext } from './types.ts';

import { CancelledFailure } from '@temporalio/common';

/** Saves one tool result; `context` is the call whose result it is. */
export type ToolResultAppender<TContext extends RouterContext = RouterContext> =
  (id: string, config: ToolResultConfig, context: TContext) => Promise<void>;

/** A thread adapter, as far as saving a tool result goes. */
export interface ToolResultSink {
  adapterId: string;
  appendToolResult(id: string, config: ToolResultConfig): Promise<void>;
}

/**
 * Saves each result through the adapter of the thread its call came from, for
 * a tool activity that sessions on different providers share. A call that
 * names no adapter, one scheduled before the router named it, saves through
 * `fallback`.
 */
export function appendToCallerThread(
  adapters: readonly ToolResultSink[],
  fallback: ToolResultSink,
): ToolResultAppender {
  const byId = new Map(adapters.map((sink) => [sink.adapterId, sink]));
  return (id, config, context) => {
    const sink = context.threadAdapter
      ? byId.get(context.threadAdapter)
      : fallback;
    if (!sink) {
      throw new Error(
        `No tool-result sink for thread adapter "${context.threadAdapter}"`,
      );
    }
    return sink.appendToolResult(id, config);
  };
}

/**
 * Wraps a tool handler to automatically append its result directly to the
 * thread and sets `resultAppended: true` on the response.
 *
 * Adapter `wrapHandler` uses this with `retainToolResponse: true` so hooks
 * can still inspect the returned data. If file-change notices are enabled,
 * those wrappers defer saving until the workflow has attached the notice.
 *
 * Called directly, this replaces `toolResponse` with a small placeholder for
 * tools whose responses may exceed Temporal's activity payload limit. All
 * other response fields survive. Message ids are stable across activity retries.
 *
 * @param threadHandler - The adapter's append-tool-result activity implementation
 * @param handler - The original tool handler
 * @param options - Retain the tool response for ordinary adapter handlers
 *
 * @example
 * ```typescript
 * const activities = adapter.createActivities();
 * const handler = withAutoAppend(
 *   activities.anthropicAppendToolResult,
 *   async (args, ctx) => ({
 *     toolResponse: JSON.stringify(largeResult),
 *     data: { summary: "..." },
 *   }),
 * );
 * ```
 */
export function withAutoAppend<
  TArgs,
  TResult,
  TContext extends RouterContext = RouterContext,
  TToolResponse = unknown,
>(
  threadHandler: ToolResultAppender<TContext>,
  handler: ActivityToolHandler<TArgs, TResult, TContext, TToolResponse>,
  options: { retainToolResponse: true },
): ActivityToolHandler<TArgs, TResult, TContext, TToolResponse>;
export function withAutoAppend<
  TArgs,
  TResult,
  TContext extends RouterContext = RouterContext,
  TToolResponse = unknown,
>(
  threadHandler: ToolResultAppender<TContext>,
  handler: ActivityToolHandler<TArgs, TResult, TContext, TToolResponse>,
): ActivityToolHandler<TArgs, TResult, TContext>;
export function withAutoAppend<
  TArgs,
  TResult,
  TContext extends RouterContext = RouterContext,
  TToolResponse = unknown,
>(
  threadHandler: ToolResultAppender<TContext>,
  handler: ActivityToolHandler<TArgs, TResult, TContext, TToolResponse>,
  options?: { retainToolResponse?: boolean },
): ActivityToolHandler<TArgs, TResult, TContext, TToolResponse | JsonValue> {
  return async (args: TArgs, context: TContext) => {
    const { signal, heartbeat, heartbeatTimeoutMs } = getActivityContext();
    // Heartbeats deliver cancellation even when a handler ignores the signal.
    const timer =
      heartbeat && heartbeatTimeoutMs !== undefined
        ? setInterval(heartbeat, Math.min(1000, heartbeatTimeoutMs / 2))
        : undefined;
    try {
      if (heartbeatTimeoutMs !== undefined) heartbeat?.();
      if (signal?.aborted)
        throw new CancelledFailure('Tool activity canceled before execution');
      const response = await handler(args, context);
      if (signal?.aborted)
        throw new CancelledFailure('Tool activity canceled before saving');

      if (
        response.rewind ||
        (context.deferToolResultAppend && options?.retainToolResponse)
      ) {
        return response;
      }

      if (response.resultAppended) {
        return options?.retainToolResponse
          ? response
          : {
              ...response,
              toolResponse: 'Response appended via withAutoAppend',
            };
      }

      // The call id survives activity retries; a random id would bypass the
      // thread manager's deduplication each time the handler is rerun.
      const messageId = `tool-result:${JSON.stringify([
        context.assistantMessageId ?? '',
        context.toolCallId,
      ])}`;
      await threadHandler(
        messageId,
        {
          threadId: context.threadId,
          ...(context.threadKey && { threadKey: context.threadKey }),
          toolCallId: context.toolCallId,
          toolName: context.toolName,
          content: response.toolResponse as JsonValue,
          // A rerun may return new data/state. Keep the saved model-facing
          // result consistent with the attempt the workflow actually receives.
          overwrite: true,
        },
        context,
      );
      if (signal?.aborted)
        throw new CancelledFailure('Tool activity canceled while saving');

      return {
        ...response,
        toolResponse: options?.retainToolResponse
          ? response.toolResponse
          : 'Response appended via withAutoAppend',
        resultAppended: true,
        resultMessageId: messageId,
      };
    } finally {
      if (timer !== undefined) clearInterval(timer);
    }
  };
}
