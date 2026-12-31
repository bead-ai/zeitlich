import {
  decodeFailure,
  handledTemporalFailure,
  toApplicationDefect,
} from '../../errors-temporal/index.ts';

import type { ActionLogToolStatus } from '../action-log/types.ts';
import type { BackgroundToolLaunch } from '../background-tool/background-tool.ts';
import { withSpan } from '../observability/tracing.ts';
import type { SandboxCalls } from '../sandbox/calls.ts';
import {
  resolveSidecarTurn,
  type SidecarTurnSettings,
} from '../sidecar/guidance.ts';
import type { JsonValue } from '../state/types.ts';
import type { TokenUsage } from '../types.ts';
import type { FileWrites } from '../virtual-fs/changes.ts';
import type {
  InferToolResults,
  ParsedToolCall,
  ParsedToolCallUnion,
  ProcessToolCallsContext,
  ProcessToolCallsResult,
  RawToolCall,
  RefreshFileTreeOption,
  RewindSignal,
  RouterContext,
  ToolArgs,
  ToolCallResult,
  ToolCallResultUnion,
  ToolDefinition,
  ToolHandler,
  ToolHandlerResponse,
  ToolMap,
  ToolNames,
  ToolResult,
  ToolRouter,
  ToolRouterOptions,
  ToolWithHandler,
} from './types.ts';

import { ActivityCancellationType } from '@temporalio/common';
import type { ActivityFunctionWithOptions } from '@temporalio/workflow';
import {
  CancellationScope,
  isCancellation,
  log,
  uuid4,
} from '@temporalio/workflow';
import type { z } from 'zod';

/** What a call answers that a stop of its session found not yet started. */
export const STOPPED_CALL_REASON = 'Not run: the person stopped this answer.';

/** How a tool call settled, with whatever the outcome carries. */
type ToolSettlement =
  | { outcome: 'returned' }
  | { outcome: 'threw'; error: Error }
  | { outcome: 'unknown-tool' };

function wantsFileTreeRefresh(
  tool: ToolMap[string] | undefined,
  args: unknown,
  result: unknown,
): boolean {
  return evaluateFileTreeOption(tool?.refreshFileTree, args, result);
}

function wantsFileChangeNotice(
  tool: ToolMap[string] | undefined,
  args: unknown,
  result: unknown,
): boolean {
  return evaluateFileTreeOption(tool?.notifyFileChanges, args, result);
}

function evaluateFileTreeOption(
  option: RefreshFileTreeOption<unknown, unknown> | undefined,
  args: unknown,
  result: unknown,
): boolean {
  if (typeof option === 'function') return option({ args, result });
  return option === true;
}

/** Wait for activity bodies and their writes before a rewind truncates the turn. */
function invokeToolHandler<
  TArgs,
  TResult,
  TContext extends RouterContext,
  TToolResponse,
>(
  handler: ToolHandler<TArgs, TResult, TContext, TToolResponse>,
  args: TArgs,
  context: TContext,
) {
  const activity = handler as typeof handler &
    Partial<
      ActivityFunctionWithOptions<
        (
          args: TArgs,
          context: TContext,
        ) => Promise<ToolHandlerResponse<TResult, TToolResponse>>
      >
    >;
  if (typeof activity.executeWithOptions === 'function') {
    return activity.executeWithOptions(
      {
        cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
      },
      [args, context],
    );
  }
  return handler(args, context);
}

/**
 * Creates a tool router for declarative tool call processing.
 * Combines tool definitions with handlers in a single API.
 *
 * @example
 * ```typescript
 * const router = createToolRouter({
 *   threadId,
 *   tools: {
 *     Read: {
 *       name: "FileRead",
 *       description: "Read file contents",
 *       schema: z.object({ path: z.string() }),
 *       handler: async (args, ctx) => ({
 *         content: `Read ${args.path}`,
 *         result: { path: args.path, content: "..." },
 *       }),
 *     },
 *   },
 *   hooks: { onPreToolUse, onPostToolUse },
 * });
 *
 * // Parse raw tool calls from LLM
 * const parsed = router.parseToolCall(rawToolCall);
 *
 * // Process tool calls
 * const results = await router.processToolCalls([parsed]);
 * ```
 */
export function createToolRouter<T extends ToolMap>(
  options: ToolRouterOptions<T>,
): ToolRouter<T> {
  const { appendToolResult, launchBackground } = options;
  type ToolResults = InferToolResults<T>;

  // The file-change notice due on the result being appended, if any.
  const fileChangePrefix = (messageId: string): { prefix?: string } => {
    const prefix = options.takeFileChangeNotice?.(messageId);
    return prefix ? { prefix } : {};
  };

  // Build internal lookup map by tool name
  const toolMap = new Map<string, ToolMap[string]>();
  for (const [_key, tool] of Object.entries(options.tools)) {
    toolMap.set(tool.name, tool);
  }

  const resolve = <Value>(v: Value | (() => Value)): Value =>
    typeof v === 'function' ? (v as () => Value)() : v;

  const isEnabled = (tool: ToolMap[string]): boolean =>
    resolve(tool.enabled) ?? true;

  if (options.plugins) {
    for (const plugin of options.plugins) {
      toolMap.set(plugin.name, plugin);
    }
  }

  /** Run global → per-tool pre-hooks. Returns null to skip, or the (possibly modified) args/context. */
  async function runPreHooks(
    toolCall: ParsedToolCallUnion<T>,
    tool: ToolMap[string] | undefined,
    turn: number,
  ): Promise<
    | { skip: true; reason?: JsonValue }
    | { skip: false; args: unknown; context: Partial<RouterContext> }
  > {
    let effectiveArgs: unknown = toolCall.args;
    let effectiveContext: Partial<RouterContext> = {};

    if (options.hooks?.onPreToolUse) {
      const preResult = await options.hooks.onPreToolUse({
        toolCall,
        threadId: options.threadId,
        turn,
      });
      if (preResult?.skip) return { skip: true, reason: preResult.reason };
      if (preResult?.modifiedArgs !== undefined)
        effectiveArgs = preResult.modifiedArgs;
      if (preResult?.modifiedContext !== undefined)
        effectiveContext = {
          ...effectiveContext,
          ...preResult.modifiedContext,
        };
    }

    if (tool?.hooks?.onPreToolUse) {
      const preResult = await tool.hooks.onPreToolUse({
        args: effectiveArgs,
        threadId: options.threadId,
        turn,
      });
      if (preResult?.skip) return { skip: true, reason: preResult.reason };
      if (preResult?.modifiedArgs !== undefined)
        effectiveArgs = preResult.modifiedArgs;
      if (preResult?.modifiedContext !== undefined)
        effectiveContext = {
          ...effectiveContext,
          ...preResult.modifiedContext,
        };
    }

    return { skip: false, args: effectiveArgs, context: effectiveContext };
  }

  /**
   * Run per-tool → global failure hooks. Returns recovery content/result,
   * or a generic error response if no hook recovers.
   */
  async function runFailureHooks(
    toolCall: ParsedToolCallUnion<T>,
    tool: ToolMap[string] | undefined,
    error: unknown,
    effectiveArgs: unknown,
    turn: number,
  ): Promise<{ content: JsonValue; result: unknown }> {
    const err = error instanceof Error ? error : new Error(String(error));
    const errorStr = String(error);

    if (tool?.hooks?.onPostToolUseFailure) {
      const r = await tool.hooks.onPostToolUseFailure({
        args: effectiveArgs,
        error: err,
        threadId: options.threadId,
        turn,
      });
      if (r?.fallbackContent !== undefined)
        return {
          content: r.fallbackContent,
          result: { error: errorStr, recovered: true },
        };
      if (r?.suppress)
        return {
          content: JSON.stringify({ error: errorStr, suppressed: true }),
          result: { error: errorStr, suppressed: true },
        };
    }

    if (options.hooks?.onPostToolUseFailure) {
      const r = await options.hooks.onPostToolUseFailure({
        toolCall,
        error: err,
        threadId: options.threadId,
        turn,
      });
      if (r?.fallbackContent !== undefined)
        return {
          content: r.fallbackContent,
          result: { error: errorStr, recovered: true },
        };
      if (r?.suppress)
        return {
          content: JSON.stringify({ error: errorStr, suppressed: true }),
          result: { error: errorStr, suppressed: true },
        };
    }

    return {
      content: JSON.stringify({
        error:
          'The tool encountered an error. Please try again or use a different approach.',
      }),
      result: { error: errorStr, suppressed: true },
    };
  }

  /**
   * Run the success hooks, then the settled hooks, per-tool before global.
   *
   * `onPostToolUseSuccess` only runs when the handler returned, so no hook
   * there can be handed the error payload synthesised above. `onPostToolUse`
   * runs either way and says which happened.
   */
  async function runPostHooks(
    toolCall: ParsedToolCallUnion<T>,
    tool: ToolMap[string] | undefined,
    toolResult: ToolCallResultUnion<ToolResults>,
    effectiveArgs: unknown,
    turn: number,
    durationMs: number,
    settlement: ToolSettlement,
  ): Promise<JsonValue | undefined> {
    let modifiedContent: JsonValue | undefined;
    const returned = settlement.outcome === 'returned';
    if (returned && tool?.hooks?.onPostToolUseSuccess) {
      const replacement = await tool.hooks.onPostToolUseSuccess({
        args: effectiveArgs,
        result: toolResult.data,
        threadId: options.threadId,
        turn,
        durationMs,
        ...(toolResult.metadata && { metadata: toolResult.metadata }),
      });
      if (replacement?.modifiedContent !== undefined)
        modifiedContent = replacement.modifiedContent;
    }
    const base = {
      toolCall,
      threadId: options.threadId,
      turn,
      durationMs,
    };
    if (returned && options.hooks?.onPostToolUseSuccess) {
      const replacement = await options.hooks.onPostToolUseSuccess({
        ...base,
        result: toolResult,
      });
      if (replacement?.modifiedContent !== undefined)
        modifiedContent = replacement.modifiedContent;
    }
    if (tool?.hooks?.onPostToolUse) {
      await tool.hooks.onPostToolUse({
        args: effectiveArgs,
        ...settlement,
        threadId: options.threadId,
        turn,
        durationMs,
        ...(toolResult.metadata && { metadata: toolResult.metadata }),
      });
    }
    if (options.hooks?.onPostToolUse) {
      await options.hooks.onPostToolUse({ ...base, ...settlement });
    }
    return modifiedContent;
  }

  /**
   * Internal per-tool-call outcome. `rewind` signals the caller that the
   * handler requested a session-level rewind; when present, the result is
   * not appended to the thread and siblings should be cancelled.
   */
  interface PendingAppend {
    toolCallId: string;
    toolName: string;
    content: JsonValue;
    messageId?: string;
    overwrite?: boolean;
  }

  type ProcessedToolCall =
    | {
        kind: 'result';
        value: ToolCallResultUnion<ToolResults>;
        pendingAppend?: PendingAppend;
        /** Set when the call wants the batch's single file-tree refresh. */
        refreshFileTree?: boolean;
        /** The files the call wrote for the model; the batch refreshes for them too. */
        fileWrites?: FileWrites;
        /** Set when the call asks for the file changes to be told (manual mode). */
        notifyFileChanges?: boolean;
      }
    | { kind: 'rewind'; signal: RewindSignal }
    | { kind: 'skipped'; pendingAppend?: PendingAppend };

  // What a batch asks of the file tree, settled once every call in it has:
  // one refresh, then the model's own writes counted as known, then the
  // manual-mode trigger.
  function batchFileTree() {
    let refresh = false;
    let notify = false;
    const writes: FileWrites = { written: [], removed: [] };
    return {
      add(outcome: {
        refreshFileTree?: boolean;
        fileWrites?: FileWrites;
        notifyFileChanges?: boolean;
      }): void {
        refresh ||= outcome.refreshFileTree === true;
        notify ||= outcome.notifyFileChanges === true;
        if (outcome.fileWrites) {
          writes.written.push(...outcome.fileWrites.written);
          writes.removed.push(...outcome.fileWrites.removed);
        }
      },
      async settle(assistantMessageId: string | undefined): Promise<void> {
        const wrote = writes.written.length > 0 || writes.removed.length > 0;
        if (refresh || wrote) await options.refreshFileTree?.();
        if (wrote) options.learnFileWrites?.(writes, assistantMessageId);
        if (notify) options.notifyFileChanges?.();
      },
    };
  }

  async function processToolCall(
    toolCall: ParsedToolCallUnion<T>,
    turn: number,
    sandboxId?: string,
    onRewindRequested?: (signal: RewindSignal) => void,
    assistantMessageId?: string,
    persistThreadState?: () => Promise<void>,
    deferAppend?: boolean,
    browserSessionId?: string,
    sandboxCalls?: SandboxCalls,
  ): Promise<ProcessedToolCall> {
    const startTime = Date.now();
    const tool = toolMap.get(toolCall.name);

    // --- Action log: `tool.start` before the pre-hooks, so `describe` sees
    // the model's own args and a skipped call still gets its pair. ---
    const emitAction =
      options.actionLog && !options.actionLog.skipTools?.has(toolCall.name)
        ? options.actionLog.emit
        : undefined;
    const describedCall = {
      id: toolCall.id,
      name: toolCall.name,
      args: toolCall.args,
    };
    const startEntry = emitAction?.(
      {
        kind: 'tool.start',
        tool: toolCall.name,
        toolCallId: toolCall.id,
        turn,
      },
      { kind: 'tool.start', toolCall: describedCall },
      tool?.actionLog,
    );
    const recordToolEnd = (
      status: ActionLogToolStatus,
      detail: {
        error?: Error;
        reason?: string;
        result?: unknown;
        metadata?: Record<string, unknown>;
      } = {},
    ): void => {
      if (!emitAction) return;
      const message = detail.error?.message ?? detail.reason;
      emitAction(
        {
          kind: 'tool.end',
          tool: toolCall.name,
          toolCallId: toolCall.id,
          turn,
          ...(startEntry && { startId: startEntry.id }),
          status,
          durationMs: Date.now() - startTime,
          ...(message !== undefined && { error: message }),
        },
        {
          kind: 'tool.end',
          toolCall: describedCall,
          status,
          ...(detail.result !== undefined && { result: detail.result }),
          ...(detail.error && { error: detail.error }),
          ...(detail.metadata && { metadata: detail.metadata }),
        },
        tool?.actionLog,
      );
    };

    let preResult: Awaited<ReturnType<typeof runPreHooks>>;
    try {
      preResult = options.isStopped?.()
        ? { skip: true, reason: STOPPED_CALL_REASON }
        : await runPreHooks(toolCall, tool, turn);
    } catch (error) {
      // A hook that throws fails the whole batch, so close the pair first:
      // an open `tool.start` would otherwise read as still running.
      recordToolEnd(isCancellation(error) ? 'cancelled' : 'failed', {
        error: error instanceof Error ? error : new Error(String(error)),
      });
      throw error;
    }
    const skipCall = async (
      skipReason: JsonValue,
    ): Promise<{ kind: 'skipped'; pendingAppend?: PendingAppend }> => {
      recordToolEnd('skipped', {
        reason:
          typeof skipReason === 'string'
            ? skipReason
            : JSON.stringify(skipReason),
      });
      const skipContent = JSON.stringify({
        skipped: true,
        reason: skipReason,
      });
      if (deferAppend) {
        return {
          kind: 'skipped',
          pendingAppend: {
            toolCallId: toolCall.id,
            toolName: toolCall.name,
            content: skipContent,
          },
        };
      }
      const messageId = uuid4();
      await appendToolResult(messageId, {
        threadId: options.threadId,
        threadKey: options.threadKey,
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        content: skipContent,
        ...fileChangePrefix(messageId),
      });
      return { kind: 'skipped' };
    };
    if (preResult.skip) {
      return skipCall(preResult.reason ?? 'Skipped by PreToolUse hook');
    }
    const effectiveArgs = preResult.args;
    const contextOverrides = preResult.context;

    log.debug('tool call dispatched', {
      toolName: toolCall.name,
      toolCallId: toolCall.id,
      turn,
    });

    let result: unknown;
    let content!: JsonValue;
    let resultAppended = false;
    let resultMessageId: string | undefined;
    let metadata: Record<string, unknown> | undefined;
    let usage: TokenUsage | undefined;
    let stateUpdate: Record<string, JsonValue> | undefined;
    let fileWrites: FileWrites | undefined;
    let sidecarContext: string | undefined;
    let sidecarTurn: SidecarTurnSettings | undefined;
    let rewindRequested = false;
    let settlement: ToolSettlement = { outcome: 'returned' };

    const threadAdapter = options.threadAdapter?.();
    try {
      if (tool) {
        const routerContext: RouterContext = {
          threadId: options.threadId,
          ...(options.threadKey && { threadKey: options.threadKey }),
          ...(threadAdapter !== undefined && { threadAdapter }),
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          turn,
          ...(sandboxId !== undefined && { sandboxId }),
          ...(browserSessionId !== undefined && { browserSessionId }),
          ...(assistantMessageId !== undefined && { assistantMessageId }),
          ...(persistThreadState !== undefined && { persistThreadState }),
          ...(options.forkDepths !== undefined && {
            forkDepths: options.forkDepths,
          }),
          ...(launchBackground && {
            runInBackground: (launch: BackgroundToolLaunch) =>
              launchBackground(
                { toolName: toolCall.name, toolCallId: toolCall.id },
                launch,
              ),
          }),
          ...contextOverrides,
          ...(options.takeFileChangeNotice && { deferToolResultAppend: true }),
        };
        const invoke = (context: RouterContext) =>
          withSpan(`tool:${toolCall.name}`, () =>
            invokeToolHandler(tool.handler, effectiveArgs, context),
          );
        const response = sandboxCalls
          ? await sandboxCalls.run(tool.sandbox, (startedId, starting) =>
              invoke({
                ...routerContext,
                ...(startedId !== undefined && { sandboxId: startedId }),
                ...(starting && { sandboxStarting: starting }),
              }),
            )
          : await invoke(routerContext);
        if (response.skipped) return skipCall(response.skipped.reason);
        result = response.data;
        content = response.toolResponse as JsonValue;
        resultAppended = response.resultAppended === true;
        resultMessageId = response.resultMessageId;
        metadata = response.metadata;
        usage = response.usage;
        rewindRequested = response.rewind === true;
        fileWrites = response.fileWrites;

        // Registration-site derivation, for handlers that can't compute
        // their own `stateUpdate` — a proxied activity, or a subagent body
        // whose result schema is shared with its own workflow. Shallow-
        // merged over the handler's own `stateUpdate` (derivation wins on a
        // shared key) and skipped on rewind, since a rewound call is never
        // applied anyway (see the early return below).
        const derivedUpdate = rewindRequested
          ? undefined
          : tool.stateUpdate?.({
              args: effectiveArgs,
              result: response.data,
              ...(response.metadata && { metadata: response.metadata }),
            });
        stateUpdate =
          response.stateUpdate || derivedUpdate
            ? { ...response.stateUpdate, ...derivedUpdate }
            : undefined;
        sidecarContext = rewindRequested
          ? undefined
          : tool.sidecarContext?.({
              args: effectiveArgs,
              result: response.data,
            }) || undefined;
        sidecarTurn = rewindRequested
          ? undefined
          : resolveSidecarTurn(tool.sidecarTurn, {
              args: effectiveArgs,
              result: response.data,
            });
      } else {
        settlement = { outcome: 'unknown-tool' };
        result = { error: `Unknown tool: ${toolCall.name}` };
        content = JSON.stringify(result, null, 2);
        recordToolEnd('failed', { reason: `Unknown tool: ${toolCall.name}` });
      }
    } catch (error) {
      if (isCancellation(error)) {
        recordToolEnd('cancelled');
        throw error;
      }
      settlement = {
        outcome: 'threw',
        error: error instanceof Error ? error : new Error(String(error)),
      };
      // Only the message: a failure hook may hand the model a recovery
      // payload below, and that is the model's business, not the log's.
      recordToolEnd('failed', { error: settlement.error });
      // The failure hooks below hand the model a result and the session runs
      // on, so no terminal sink reports this. A business condition is an
      // outcome the model is expected to work around; anything else is
      // trouble a reader has to see.
      const decoded = decodeFailure(error);
      const handled = handledTemporalFailure('tool_router.tool_call', error);
      const failed = {
        toolName: toolCall.name,
        toolCallId: toolCall.id,
        turn,
        durationMs: Date.now() - startTime,
      };
      if (
        decoded.tag === 'Application' &&
        decoded.failure.kind === 'business'
      ) {
        // `failure.*` without the `site`: a condition the model routes around
        // is not a degradation, and one `site` per recovered tool call would
        // swamp every other swallow on the board.
        log.info('tool call failed', { ...failed, failure: handled.failure });
      } else {
        log.warn('tool call failed', { ...failed, ...handled });
      }
      const recovery = await runFailureHooks(
        toolCall,
        tool,
        error,
        effectiveArgs,
        turn,
      );
      result = recovery.result;
      content = recovery.content;
    }

    if (rewindRequested) {
      const signal: RewindSignal = {
        toolCallId: toolCall.id,
        toolName: toolCall.name,
      };
      recordToolEnd('rewound', { result });
      log.info('tool requested rewind', { ...signal });
      onRewindRequested?.(signal);
      return { kind: 'rewind', signal };
    }

    if (stateUpdate) {
      options.applyStateUpdate?.(stateUpdate);
    }

    // Keep the ordinary append before post-hooks: observing hooks can read
    // the saved result, and existing Temporal histories keep their ordering.
    let appendedInWorkflow = false;
    let savedPrefix: { prefix?: string } | undefined;
    if (!resultAppended && !deferAppend) {
      resultMessageId = uuid4();
      savedPrefix = fileChangePrefix(resultMessageId);
      await appendToolResult.executeWithOptions(
        { summary: `Append ${toolCall.name} result` },
        [
          resultMessageId,
          {
            threadId: options.threadId,
            threadKey: options.threadKey,
            toolCallId: toolCall.id,
            toolName: toolCall.name,
            content,
            ...savedPrefix,
          },
        ],
      );
      appendedInWorkflow = true;
    }

    const durationMs = Date.now() - startTime;

    const toolResult = {
      toolCallId: toolCall.id,
      name: toolCall.name,
      data: result,
      ...(usage && { usage }),
      ...(metadata && { metadata }),
      ...(stateUpdate && { stateUpdate }),
      ...(sidecarContext && { sidecarContext }),
      ...(sidecarTurn && { sidecarTurn }),
    } as ToolCallResultUnion<ToolResults>;

    log.debug('tool call completed', {
      toolName: toolCall.name,
      toolCallId: toolCall.id,
      turn,
      durationMs,
    });

    if (settlement.outcome === 'returned') {
      recordToolEnd('completed', {
        result,
        ...(metadata && { metadata }),
      });
    }

    // A call that threw may still have written files, so it asks too. The
    // batch refreshes once, after every call settled.
    let refreshAfterBatch = false;
    if (
      settlement.outcome !== 'unknown-tool' &&
      options.refreshFileTree &&
      wantsFileTreeRefresh(
        tool,
        effectiveArgs,
        settlement.outcome === 'returned' ? result : undefined,
      )
    ) {
      refreshAfterBatch = true;
    }
    const notifyAfterBatch =
      settlement.outcome !== 'unknown-tool' &&
      options.notifyFileChanges !== undefined &&
      wantsFileChangeNotice(
        tool,
        effectiveArgs,
        settlement.outcome === 'returned' ? result : undefined,
      );

    const modifiedContent = await runPostHooks(
      toolCall,
      tool,
      toolResult,
      effectiveArgs,
      turn,
      durationMs,
      settlement,
    );

    if (modifiedContent !== undefined) {
      if (resultAppended && resultMessageId === undefined) {
        throw toApplicationDefect(
          new Error(
            'Hook replacements require resultMessageId for an auto-appended result',
          ),
        );
      }
      content = modifiedContent;
    }

    // A replaced result is appended again below, and reported with it.
    if (
      resultAppended &&
      modifiedContent === undefined &&
      resultMessageId !== undefined
    ) {
      options.onResultSaved?.({
        threadId: options.threadId,
        messageId: resultMessageId,
        toolCallId: toolCall.id,
        toolName: toolCall.name,
      });
    }

    const needsAppend = !resultAppended || modifiedContent !== undefined;
    if (modifiedContent !== undefined && !deferAppend) {
      const messageId = resultMessageId ?? uuid4();
      await appendToolResult.executeWithOptions(
        {
          summary: `Append ${toolCall.name} result`,
        },
        [
          messageId,
          {
            threadId: options.threadId,
            threadKey: options.threadKey,
            toolCallId: toolCall.id,
            toolName: toolCall.name,
            content,
            ...((resultAppended || appendedInWorkflow) && { overwrite: true }),
            ...(savedPrefix ?? fileChangePrefix(messageId)),
          },
        ],
      );
    }

    return {
      kind: 'result',
      value: toolResult,
      ...(refreshAfterBatch && { refreshFileTree: true }),
      ...(fileWrites && { fileWrites }),
      ...(notifyAfterBatch && { notifyFileChanges: true }),
      ...(needsAppend &&
        deferAppend && {
          pendingAppend: {
            toolCallId: toolCall.id,
            toolName: toolCall.name,
            content,
            ...(resultMessageId && { messageId: resultMessageId }),
            ...(resultAppended && { overwrite: true }),
          },
        }),
    };
  }

  return {
    hasTools(): boolean {
      return Array.from(toolMap.values()).some(isEnabled);
    },

    parseToolCall(toolCall: RawToolCall): ParsedToolCallUnion<T> {
      const tool = toolMap.get(toolCall.name);

      if (!tool || !isEnabled(tool)) {
        throw new Error(`Tool ${toolCall.name} not found`);
      }

      const parsedArgs = resolve(tool.schema).parse(toolCall.args);

      return {
        id: toolCall.id ?? '',
        name: toolCall.name,
        args: parsedArgs,
      } as ParsedToolCallUnion<T>;
    },

    hasTool(name: string): boolean {
      const tool = toolMap.get(name);
      return tool !== undefined && isEnabled(tool);
    },

    getToolNames(): ToolNames<T>[] {
      return Array.from(toolMap.entries())
        .filter(([, tool]) => isEnabled(tool))
        .map(([name]) => name);
    },

    getToolDefinitions(): ToolDefinition[] {
      return Array.from(toolMap)
        .filter(([, tool]) => isEnabled(tool))
        .map(([name, tool]) => ({
          name,
          description: resolve(tool.description),
          schema: resolve(tool.schema),
          strict: tool.strict,
          max_uses: tool.max_uses,
        }));
    },

    async processToolCalls(
      toolCalls: ParsedToolCallUnion<T>[],
      context?: ProcessToolCallsContext,
    ): Promise<ProcessToolCallsResult<ToolResults>> {
      const attachRewind = (
        arr: ToolCallResultUnion<ToolResults>[],
        rewind: RewindSignal | undefined,
      ): ProcessToolCallsResult<ToolResults> => {
        if (rewind) {
          (arr as ProcessToolCallsResult<ToolResults>).rewind = rewind;
        }
        return arr;
      };

      if (toolCalls.length === 0) {
        return attachRewind([], undefined);
      }

      const turn = context?.turn ?? 0;
      const sandboxId = context?.sandboxId;
      const sandboxCalls = context?.sandboxCalls;
      const browserSessionId = context?.browserSessionId;
      const assistantMessageId = context?.assistantMessageId;
      const persistThreadState = context?.persistThreadState;

      let rewindSignal: RewindSignal | undefined;

      if (options.parallel) {
        const scope = new CancellationScope({ cancellable: true });
        const onRewindRequested = (signal: RewindSignal): void => {
          if (!rewindSignal) {
            rewindSignal = signal;
            // Cancel all other in-flight tool calls in this batch.
            scope.cancel();
          }
        };

        const outcomes = await scope.run(async () =>
          Promise.allSettled(
            toolCalls.map((tc) =>
              processToolCall(
                tc,
                turn,
                sandboxId,
                onRewindRequested,
                assistantMessageId,
                persistThreadState,
                true,
                browserSessionId,
                sandboxCalls,
              ),
            ),
          ),
        );

        // Fail fast on non-cancellation rejections before appending
        // anything, so the thread stays clean for retry/truncation.
        for (const outcome of outcomes) {
          if (
            outcome.status === 'rejected' &&
            !isCancellation(outcome.reason)
          ) {
            throw outcome.reason;
          }
        }

        const results: ToolCallResultUnion<ToolResults>[] = [];
        const batch = batchFileTree();
        for (const outcome of outcomes) {
          if (outcome.status === 'rejected') {
            continue;
          }
          if (outcome.value.kind === 'result') {
            results.push(outcome.value.value);
            batch.add(outcome.value);
          }
        }
        const settleFileTree = (): Promise<void> =>
          batch.settle(assistantMessageId);
        // With file changes on, the batch settles its file tree before its
        // results are appended, so its own changes land on the first one.
        const settleBeforeAppend = options.takeFileChangeNotice !== undefined;
        if (settleBeforeAppend) await settleFileTree();

        // Append deferred results in original call order so positional
        // correlation between function calls and responses is preserved.
        if (!rewindSignal) {
          for (const outcome of outcomes) {
            if (
              outcome.status === 'fulfilled' &&
              outcome.value.kind !== 'rewind' &&
              outcome.value.pendingAppend
            ) {
              const pa = outcome.value.pendingAppend;
              const messageId = pa.messageId ?? uuid4();
              await appendToolResult.executeWithOptions(
                { summary: `Append ${pa.toolName} result` },
                [
                  messageId,
                  {
                    threadId: options.threadId,
                    threadKey: options.threadKey,
                    toolCallId: pa.toolCallId,
                    toolName: pa.toolName,
                    content: pa.content,
                    ...(pa.overwrite && { overwrite: true }),
                    ...fileChangePrefix(messageId),
                  },
                ],
              );
            }
          }
        }

        if (!settleBeforeAppend) await settleFileTree();
        return attachRewind(results, rewindSignal);
      }

      // With file changes on, the last call's result is held back until
      // the batch's refresh, so the batch's own changes land on it. A last
      // call with nothing to append (a rewind, or a handler that appended
      // itself) leaves them for the next tool result or user message.
      const holdLastResult = options.takeFileChangeNotice !== undefined;
      const results: ToolCallResultUnion<ToolResults>[] = [];
      const batch = batchFileTree();
      let heldAppend: PendingAppend | undefined;
      for (const [index, toolCall] of toolCalls.entries()) {
        const outcome = await processToolCall(
          toolCall,
          turn,
          sandboxId,
          undefined,
          assistantMessageId,
          persistThreadState,
          holdLastResult && index === toolCalls.length - 1,
          browserSessionId,
          sandboxCalls,
        );
        if (outcome.kind === 'rewind') {
          rewindSignal = outcome.signal;
          break;
        }
        heldAppend = outcome.pendingAppend;
        if (outcome.kind === 'result') {
          results.push(outcome.value);
          batch.add(outcome);
        }
      }
      await batch.settle(assistantMessageId);
      if (heldAppend) {
        const messageId = heldAppend.messageId ?? uuid4();
        await appendToolResult.executeWithOptions(
          { summary: `Append ${heldAppend.toolName} result` },
          [
            messageId,
            {
              threadId: options.threadId,
              threadKey: options.threadKey,
              toolCallId: heldAppend.toolCallId,
              toolName: heldAppend.toolName,
              content: heldAppend.content,
              ...(heldAppend.overwrite && { overwrite: true }),
              ...fileChangePrefix(messageId),
            },
          ],
        );
      }
      return attachRewind(results, rewindSignal);
    },

    async processToolCallsByName<TName extends ToolNames<T>, TResult>(
      toolCalls: ParsedToolCallUnion<T>[],
      toolName: TName,
      handler: ToolHandler<ToolArgs<T, TName>, TResult>,
      context?: ProcessToolCallsContext,
    ): Promise<ToolCallResult<TName, TResult>[]> {
      const matchingCalls = toolCalls.filter((tc) => tc.name === toolName);

      if (matchingCalls.length === 0) {
        return [];
      }

      const processOne = async (
        toolCall: ParsedToolCallUnion<T>,
        deferAppend?: boolean,
      ): Promise<{
        result: ToolCallResult<TName, TResult>;
        pendingAppend?: PendingAppend;
      }> => {
        const routerContext: RouterContext = {
          threadId: options.threadId,
          ...(options.threadKey && { threadKey: options.threadKey }),
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          ...(options.takeFileChangeNotice && { deferToolResultAppend: true }),
          ...(context?.sandboxId !== undefined && {
            sandboxId: context.sandboxId,
          }),
          ...(context?.browserSessionId !== undefined && {
            browserSessionId: context.browserSessionId,
          }),
          ...(context?.assistantMessageId !== undefined && {
            assistantMessageId: context.assistantMessageId,
          }),
          ...(context?.persistThreadState !== undefined && {
            persistThreadState: context.persistThreadState,
          }),
          ...(options.forkDepths !== undefined && {
            forkDepths: options.forkDepths,
          }),
          ...(launchBackground && {
            runInBackground: (launch: BackgroundToolLaunch) =>
              launchBackground(
                { toolName: toolCall.name, toolCallId: toolCall.id },
                launch,
              ),
          }),
        };
        const response = await withSpan(`tool:${toolCall.name}`, () =>
          invokeToolHandler(
            handler,
            toolCall.args as ToolArgs<T, TName>,
            routerContext,
          ),
        );

        if (!response.rewind && response.stateUpdate) {
          options.applyStateUpdate?.(response.stateUpdate);
        }

        const needsAppend = !response.resultAppended;
        if (!needsAppend && response.resultMessageId !== undefined) {
          options.onResultSaved?.({
            threadId: options.threadId,
            messageId: response.resultMessageId,
            toolCallId: toolCall.id,
            toolName: toolCall.name,
          });
        }
        if (needsAppend && !deferAppend) {
          const messageId = uuid4();
          await appendToolResult.executeWithOptions(
            {
              summary: `Append ${toolCall.name} result`,
            },
            [
              messageId,
              {
                threadId: options.threadId,
                threadKey: options.threadKey,
                toolCallId: toolCall.id,
                toolName: toolCall.name,
                content: response.toolResponse,
                ...fileChangePrefix(messageId),
              },
            ],
          );
        }

        return {
          result: {
            toolCallId: toolCall.id,
            name: toolCall.name as TName,
            data: response.data,
            ...(response.usage && { usage: response.usage }),
            ...(response.metadata && { metadata: response.metadata }),
            ...(response.stateUpdate && { stateUpdate: response.stateUpdate }),
          },
          ...(needsAppend &&
            deferAppend && {
              pendingAppend: {
                toolCallId: toolCall.id,
                toolName: toolCall.name,
                content: response.toolResponse,
              },
            }),
        };
      };

      if (options.parallel) {
        const outcomes = await Promise.all(
          matchingCalls.map((tc) => processOne(tc, true)),
        );
        for (const { pendingAppend } of outcomes) {
          if (pendingAppend) {
            const messageId = uuid4();
            await appendToolResult.executeWithOptions(
              { summary: `Append ${pendingAppend.toolName} result` },
              [
                messageId,
                {
                  threadId: options.threadId,
                  threadKey: options.threadKey,
                  toolCallId: pendingAppend.toolCallId,
                  toolName: pendingAppend.toolName,
                  content: pendingAppend.content,
                  ...fileChangePrefix(messageId),
                },
              ],
            );
          }
        }
        return outcomes.map((o) => o.result);
      }

      const results: ToolCallResult<TName, TResult>[] = [];
      for (const toolCall of matchingCalls) {
        const { result } = await processOne(toolCall);
        results.push(result);
      }
      return results;
    },

    filterByName<TName extends ToolNames<T>>(
      toolCalls: ParsedToolCallUnion<T>[],
      name: TName,
    ): ParsedToolCall<TName, ToolArgs<T, TName>>[] {
      return toolCalls.filter(
        (tc): tc is ParsedToolCall<TName, ToolArgs<T, TName>> =>
          tc.name === name,
      );
    },

    hasToolCall(
      toolCalls: ParsedToolCallUnion<T>[],
      name: ToolNames<T>,
    ): boolean {
      return toolCalls.some((tc) => tc.name === name);
    },

    getResultsByName<TName extends ToolNames<T>>(
      results: ToolCallResultUnion<ToolResults>[],
      name: TName,
    ): ToolCallResult<TName, ToolResult<T, TName>>[] {
      return results.filter((r) => r.name === name) as ToolCallResult<
        TName,
        ToolResult<T, TName>
      >[];
    },
  };
}

/**
 * Identity function that creates a generic inference context for a tool definition.
 * TypeScript infers TResult from the handler and flows it to hooks automatically.
 *
 * @example
 * ```typescript
 * tools: {
 *   AskUser: defineTool({
 *     ...askUserTool,
 *     handler: handleAskUser,
 *     hooks: {
 *       onPostToolUseSuccess: ({ result }) => {
 *         // result is correctly typed as the handler's return data type
 *       },
 *     },
 *   }),
 * }
 * ```
 */
export function defineTool<
  TName extends string,
  TSchema extends z.ZodType,
  TResult,
  TContext extends RouterContext = RouterContext,
  TToolResponse = JsonValue,
>(
  tool: ToolWithHandler<TName, TSchema, TResult, TContext, TToolResponse>,
): ToolWithHandler<TName, TSchema, TResult, TContext, TToolResponse> {
  return tool;
}

/**
 * Utility to check if there were no tool calls besides a specific one
 */
export function hasNoOtherToolCalls<T extends ToolMap>(
  toolCalls: ParsedToolCallUnion<T>[],
  excludeName: ToolNames<T>,
): boolean {
  return toolCalls.filter((tc) => tc.name !== excludeName).length === 0;
}
