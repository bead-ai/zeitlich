import type {
  AppendHumanMessageOptions,
  AppendMessageOptions,
  ForkedThread,
  PrefixedThreadOps,
  ScopedPrefix,
} from '../../lib/session/types.ts';
import type {
  LoadedThreadState,
  LoadThreadStateOptions,
  PersistedThreadState,
  PersistedThreadStateChanges,
  SaveThreadStateResult,
} from '../../lib/state/types.ts';
import type { ColdThreadStore } from '../../lib/thread/cold-store.ts';
import { pageOfThreadState } from '../../lib/thread/paged-state.ts';
import {
  isStateChanges,
  omitStateFields,
} from '../../lib/thread/state-changes.ts';
import { createTieredThreadManager } from '../../lib/thread/tiered.ts';
import type {
  ProviderThreadManager,
  ThreadManagerHooks,
  ThreadRedis as Redis,
} from '../../lib/thread/types.ts';
import { withAutoAppend } from '../../lib/tool-router/auto-append.ts';
import type {
  ActivityToolHandler,
  RouterContext,
  ToolHandlerResponse,
} from '../../lib/tool-router/types.ts';
import type { ToolResultConfig } from '../../lib/types.ts';
import { guardThreadOps } from './redis-reply.ts';

interface ThreadManagerBaseConfig {
  redis: Redis;
  threadId: string;
  key?: string;
  ttlSeconds?: number;
}

/** What one provider adapter supplies to {@link createThreadAdapter}. */
export interface ThreadAdapterSpec<
  TId extends string,
  TStored,
  TContent,
  TSystemContent,
  TToolContent,
  TMessage,
  TManager extends ProviderThreadManager<
    TStored,
    TContent,
    TToolContent,
    TSystemContent
  >,
> {
  adapterId: TId;
  redis: Redis;
  ttlSeconds?: number;
  coldStore?: ColdThreadStore;
  onForkPrepareThread?: ThreadManagerHooks<TStored>['onForkPrepareThread'];
  onForkTransform?: ThreadManagerHooks<TStored>['onForkTransform'];
  createManager: (config: ThreadManagerBaseConfig) => TManager;
  idOf: (message: TStored) => string;
  /** Stores the model's response, the one write whose shape each provider owns. */
  appendAgentMessage: (
    thread: TManager,
    id: string,
    message: TMessage,
    createdAt?: string,
  ) => Promise<void>;
}

export interface ThreadAdapter<TId extends string, TContent, TToolResponse> {
  adapterId: TId;
  /** Saves a tool result to one of this adapter's threads. */
  appendToolResult(id: string, config: ToolResultConfig): Promise<void>;
  /**
   * Create prefixed thread activities for registration on the worker.
   *
   * @param scope - Workflow name appended to the adapter prefix.
   *   Use different scopes for the main agent vs subagents to avoid collisions.
   *
   * @example
   * ```typescript
   * adapter.createActivities("codingAgent")
   * // → { anthropicCodingAgentInitializeThread, anthropicCodingAgentAppendHumanMessage, … }
   * ```
   */
  createActivities<S extends string = ''>(
    scope?: S,
  ): PrefixedThreadOps<ScopedPrefix<S, TId>, TContent>;

  /**
   * Types a tool handler and saves its result inside the activity by default.
   * Constrains `toolResponse` to the adapter's tool response type.
   */
  wrapHandler<TArgs, TResult, TContext extends RouterContext = RouterContext>(
    handler: (
      args: TArgs,
      context: TContext,
    ) => Promise<ToolHandlerResponse<TResult, TToolResponse>>,
  ): ActivityToolHandler<TArgs, TResult, TContext, TToolResponse>;
}

const capitalize = (value: string): string =>
  value.charAt(0).toUpperCase() + value.slice(1);

/**
 * The thread activities every provider adapter registers. Activity names are
 * `${adapterId}${Scope}${Op}`, which open workflow runs resolve by.
 */
export function createThreadAdapter<
  TId extends string,
  TStored,
  TContent,
  TSystemContent,
  TToolContent,
  TMessage,
  TManager extends ProviderThreadManager<
    TStored,
    TContent,
    TToolContent,
    TSystemContent
  >,
  TToolResponse,
>(
  spec: ThreadAdapterSpec<
    TId,
    TStored,
    TContent,
    TSystemContent,
    TToolContent,
    TMessage,
    TManager
  >,
): ThreadAdapter<TId, TContent, TToolResponse> {
  const base = {
    redis: spec.redis,
    ...(spec.ttlSeconds !== undefined && { ttlSeconds: spec.ttlSeconds }),
  };

  const makeProviderThread = (threadId: string, threadKey?: string) =>
    spec.createManager({ ...base, threadId, key: threadKey });

  const makeTieredBase = (threadId: string, threadKey?: string) =>
    createTieredThreadManager<TStored>({
      ...base,
      threadId,
      key: threadKey,
      idOf: spec.idOf,
      adapter: spec.adapterId,
      ...(spec.coldStore && { coldStore: spec.coldStore }),
    });

  const threadOps = guardThreadOps<TContent>({
    async initializeThread(
      threadId: string,
      threadKey?: string,
    ): Promise<void> {
      await makeProviderThread(threadId, threadKey).initialize();
    },

    async appendHumanMessage(
      threadId: string,
      id: string,
      content: TContent,
      threadKey?: string,
      options?: AppendHumanMessageOptions,
    ): Promise<void> {
      await makeProviderThread(threadId, threadKey).appendUserMessage(
        id,
        content,
        options,
      );
    },

    async appendSystemMessage(
      threadId: string,
      id: string,
      content: TSystemContent,
      threadKey?: string,
      options?: AppendMessageOptions,
    ): Promise<void> {
      await makeProviderThread(threadId, threadKey).appendSystemMessage(
        id,
        content,
        options?.createdAt,
      );
    },

    async appendToolResult(id: string, cfg: ToolResultConfig): Promise<void> {
      const {
        threadId,
        threadKey,
        toolCallId,
        toolName,
        content,
        prefix,
        overwrite,
        createdAt,
      } = cfg;
      await makeProviderThread(threadId, threadKey).appendToolResult(
        id,
        toolCallId,
        toolName,
        // The handler's response, typed by the adapter's `wrapHandler`.
        content as TToolContent,
        prefix,
        { overwrite, createdAt },
      );
    },

    async appendAgentMessage(
      threadId: string,
      id: string,
      message: TMessage,
      threadKey?: string,
      options?: AppendMessageOptions,
    ): Promise<void> {
      await spec.appendAgentMessage(
        makeProviderThread(threadId, threadKey),
        id,
        message,
        options?.createdAt,
      );
    },

    async forkThread(
      sourceThreadId: string,
      targetThreadId: string,
      threadKey?: string,
    ): Promise<ForkedThread | undefined> {
      const forked = await makeProviderThread(sourceThreadId, threadKey).fork(
        targetThreadId,
      );
      const { onForkPrepareThread, onForkTransform } = spec;
      if (!onForkPrepareThread && !onForkTransform) return undefined;
      let messages = await forked.load();
      if (onForkPrepareThread) messages = await onForkPrepareThread(messages);
      if (onForkTransform) {
        messages = messages.map((message, index, all) =>
          onForkTransform(message, index, all),
        );
      }
      await forked.replaceAll(messages);
      // A prepare hook may drop messages; the session needs to know which
      // survived to tell the model again what those messages told it.
      return { messageIds: (await forked.load()).map(spec.idOf) };
    },

    async truncateThread(
      threadId: string,
      messageId: string,
      threadKey?: string,
    ): Promise<void> {
      await makeProviderThread(threadId, threadKey).truncateFromId(messageId);
    },

    async discardMessage(
      threadId: string,
      messageId: string,
      threadKey?: string,
    ): Promise<void> {
      await makeProviderThread(threadId, threadKey).discardFromId(messageId);
    },

    async loadThreadState(
      threadId: string,
      threadKey?: string,
      options?: LoadThreadStateOptions,
    ): Promise<LoadedThreadState> {
      const state = await makeProviderThread(threadId, threadKey).loadState();
      return pageOfThreadState(
        spec.adapterId,
        omitStateFields(state, options?.omit),
        options?.page,
      );
    },

    async saveThreadState(
      threadId: string,
      state: PersistedThreadState | PersistedThreadStateChanges,
      threadKey?: string,
    ): Promise<SaveThreadStateResult> {
      const thread = makeProviderThread(threadId, threadKey);
      if (isStateChanges(state)) return thread.saveStateChanges(state);
      await thread.saveState(state);
      return {};
    },

    async hydrateThread(threadId: string, threadKey?: string): Promise<void> {
      if (!spec.coldStore) return;
      await makeTieredBase(threadId, threadKey).hydrate();
    },

    async flushThread(threadId: string, threadKey?: string): Promise<void> {
      if (!spec.coldStore) return;
      await makeTieredBase(threadId, threadKey).flush();
    },
  });

  return {
    adapterId: spec.adapterId,
    appendToolResult: threadOps.appendToolResult,
    createActivities<S extends string = ''>(scope?: S) {
      const prefix = scope
        ? `${spec.adapterId}${capitalize(scope)}`
        : spec.adapterId;
      return Object.fromEntries(
        Object.entries(threadOps).map(([op, fn]) => [
          `${prefix}${capitalize(op)}`,
          fn,
        ]),
      ) as PrefixedThreadOps<ScopedPrefix<S, TId>, TContent>;
    },
    wrapHandler: (handler) =>
      withAutoAppend(threadOps.appendToolResult, handler, {
        retainToolResponse: true,
      }),
  };
}
