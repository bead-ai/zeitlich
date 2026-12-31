import type {
  PrefixedThreadOps,
  ScopedPrefix,
} from '../../../lib/session/types.ts';
import type { ColdThreadStore } from '../../../lib/thread/cold-store.ts';
import type { ThreadRedis as Redis } from '../../../lib/thread/types.ts';
import { createThreadAdapter, type ThreadAdapter } from '../thread-ops.ts';
import { ADAPTER_ID } from './adapter-id.ts';
import {
  type AnthropicContent,
  type AnthropicThreadManagerHooks,
  createAnthropicThreadManager,
  storedMessageId,
} from './thread-manager.ts';

import type Anthropic from '@anthropic-ai/sdk';

export type AnthropicThreadOps<TScope extends string = ''> = PrefixedThreadOps<
  ScopedPrefix<TScope, typeof ADAPTER_ID>,
  AnthropicContent
>;

export interface AnthropicAdapterConfig {
  redis: Redis;
  hooks?: AnthropicThreadManagerHooks;
  /**
   * Optional durable cold tier (e.g. S3, R2, GCS). When provided,
   * the session will hydrate the thread from cold storage on entry
   * (`continue`/`fork` modes) and flush it back on every exit path.
   * When omitted, the adapter is Redis-only and `hydrateThread`/
   * `flushThread` activities are no-ops.
   */
  coldStore?: ColdThreadStore;
  /**
   * Redis TTL for the thread's keys; defaults to 90 days. Use a shorter
   * value (hours) with a cold tier.
   */
  ttlSeconds?: number;
}

/**
 * Tool response type accepted by the Anthropic adapter.
 *
 * Handlers can return:
 * - **`string`** — plain text content for the tool result.
 * - **`Anthropic.Messages.ToolResultBlockParam["content"]`** — array of content blocks
 *   (e.g. `{ type: "text", text: "..." }`, `{ type: "image", source: { ... } }`).
 *   Passed through as-is to the `tool_result` block.
 */
export type AnthropicToolResponse =
  Anthropic.Messages.ToolResultBlockParam['content'];

export type AnthropicAdapter = ThreadAdapter<
  typeof ADAPTER_ID,
  AnthropicContent,
  AnthropicToolResponse
>;

/**
 * Creates the Anthropic thread adapter: scoped thread operations to register
 * as Temporal activities on the worker, and `wrapHandler` for tool handlers.
 * Model calls go through `createAnthropicModelInvoker`, wrapped with
 * `createRunAgentActivity`.
 *
 * @example
 * ```typescript
 * import {
 *   createAnthropicAdapter,
 *   createAnthropicClient,
 *   createAnthropicModelInvoker,
 *   resolveAnthropicProvider,
 * } from 'zeitlich/adapters/thread/anthropic';
 * import { createRunAgentActivity } from 'zeitlich';
 *
 * const provider = resolveAnthropicProvider();
 * const adapter = createAnthropicAdapter({ redis });
 * const invoker = createAnthropicModelInvoker({
 *   redis,
 *   client: createAnthropicClient({ provider }),
 *   provider,
 *   model: SONNET,
 * });
 *
 * export function createActivities(temporalClient: WorkflowClient) {
 *   return {
 *     ...adapter.createActivities("codingAgent"),
 *     ...createRunAgentActivity(temporalClient, invoker, "codingAgent"),
 *   };
 * }
 * ```
 */
export function createAnthropicAdapter(
  config: AnthropicAdapterConfig,
): AnthropicAdapter {
  return createThreadAdapter({
    adapterId: ADAPTER_ID,
    redis: config.redis,
    ...(config.ttlSeconds !== undefined && { ttlSeconds: config.ttlSeconds }),
    ...(config.coldStore && { coldStore: config.coldStore }),
    ...(config.hooks?.onForkPrepareThread && {
      onForkPrepareThread: config.hooks.onForkPrepareThread,
    }),
    ...(config.hooks?.onForkTransform && {
      onForkTransform: config.hooks.onForkTransform,
    }),
    createManager: createAnthropicThreadManager,
    idOf: storedMessageId,
    appendAgentMessage: (
      thread,
      id,
      message: Anthropic.Messages.Message,
      createdAt,
    ) =>
      thread.appendAssistantMessage(
        id,
        message.content,
        createdAt ? { createdAt } : undefined,
      ),
  });
}
