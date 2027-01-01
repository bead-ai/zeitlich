import type { ModelInvoker } from '../../../lib/model/index.ts';
import type {
  PrefixedThreadOps,
  ScopedPrefix,
} from '../../../lib/session/types.ts';
import type { ColdThreadStore } from '../../../lib/thread/cold-store.ts';
import type { ThreadRedis as Redis } from '../../../lib/thread/types.ts';
import { createThreadAdapter, type ThreadAdapter } from '../thread-ops.ts';
import { ADAPTER_ID } from './adapter-id.ts';
import {
  createLangChainModelInvoker,
  type LangChainChatModel,
} from './model-invoker.ts';
import {
  createLangChainThreadManager,
  type LangChainContent,
  type LangChainThreadManagerHooks,
  type StoredMessage,
  storedMessageId,
} from './thread-manager.ts';

import type { MessageContent } from '@langchain/core/messages';

export type LangChainThreadOps<TScope extends string = ''> = PrefixedThreadOps<
  ScopedPrefix<TScope, typeof ADAPTER_ID>,
  LangChainContent
>;

export interface LangChainAdapterConfig {
  redis: Redis;
  /** Optional default model — if omitted, use `createModelInvoker()` to create invokers later */
  model?: LangChainChatModel;
  hooks?: LangChainThreadManagerHooks;
  /**
   * Optional durable cold tier (e.g. S3, R2, GCS). When provided, the session
   * will hydrate the thread from cold storage on entry (`continue`/`fork`
   * modes) and flush it back on every exit path. When omitted, the adapter is
   * Redis-only and `hydrateThread`/`flushThread` activities are no-ops.
   */
  coldStore?: ColdThreadStore;
  /**
   * Redis TTL for the thread's keys; defaults to 90 days. Use a shorter value
   * (hours) with a cold tier.
   */
  ttlSeconds?: number;
}

/** Tool response type accepted by the LangChain adapter: text or content blocks. */
export type LangChainToolResponse = MessageContent;

export interface LangChainAdapter
  extends ThreadAdapter<
    typeof ADAPTER_ID,
    LangChainContent,
    LangChainToolResponse
  > {
  /** Model invoker using the default model (only available when `model` was provided) */
  invoker: ModelInvoker<StoredMessage>;
  /** Create an invoker for a specific model (for multi-model setups) */
  createModelInvoker(model: LangChainChatModel): ModelInvoker<StoredMessage>;
}

/**
 * Creates the LangChain thread adapter: scoped thread operations to register
 * as Temporal activities on the worker, `wrapHandler` for tool handlers, and
 * model invokers over any LangChain chat model.
 *
 * @example
 * ```typescript
 * import { createLangChainAdapter } from 'zeitlich/adapters/thread/langchain';
 * import { createRunAgentActivity } from 'zeitlich';
 * import { ChatAnthropic } from '@langchain/anthropic';
 *
 * const adapter = createLangChainAdapter({
 *   redis,
 *   model: new ChatAnthropic({ model: 'claude-sonnet-4-6' }),
 * });
 *
 * export function createActivities(temporalClient: WorkflowClient) {
 *   return {
 *     ...adapter.createActivities('codingAgent'),
 *     ...createRunAgentActivity(temporalClient, adapter.invoker, 'codingAgent'),
 *   };
 * }
 * ```
 *
 * @example Several models
 * ```typescript
 * const adapter = createLangChainAdapter({ redis });
 *
 * export function createActivities(temporalClient: WorkflowClient) {
 *   return {
 *     ...adapter.createActivities('researchAgent'),
 *     ...createRunAgentActivity(
 *       temporalClient,
 *       adapter.createModelInvoker(claude),
 *       'researchAgent',
 *     ),
 *   };
 * }
 * ```
 */
export function createLangChainAdapter(
  config: LangChainAdapterConfig,
): LangChainAdapter {
  const { redis, hooks, ttlSeconds } = config;
  const base = { redis, ...(ttlSeconds !== undefined && { ttlSeconds }) };

  const adapter: ThreadAdapter<
    typeof ADAPTER_ID,
    LangChainContent,
    LangChainToolResponse
  > = createThreadAdapter({
    ...base,
    adapterId: ADAPTER_ID,
    ...(config.coldStore && { coldStore: config.coldStore }),
    ...(hooks?.onForkPrepareThread && {
      onForkPrepareThread: hooks.onForkPrepareThread,
    }),
    ...(hooks?.onForkTransform && { onForkTransform: hooks.onForkTransform }),
    createManager: createLangChainThreadManager,
    idOf: storedMessageId,
    appendAgentMessage: (thread, id, message: StoredMessage, createdAt) =>
      thread.append([
        {
          ...message,
          data: { ...message.data, id },
          createdAt: createdAt ?? new Date().toISOString(),
        },
      ]),
  });

  const createModelInvoker = (
    model: LangChainChatModel,
  ): ModelInvoker<StoredMessage> =>
    createLangChainModelInvoker({ ...base, model, hooks });

  return {
    ...adapter,
    createModelInvoker,
    invoker: config.model
      ? createModelInvoker(config.model)
      : () => {
          throw new Error(
            'No default model provided to createLangChainAdapter. ' +
              'Either pass `model` in the config or use `createModelInvoker(model)` instead.',
          );
        },
  };
}
