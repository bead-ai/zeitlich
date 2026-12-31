import type {
  PrefixedThreadOps,
  ScopedPrefix,
} from '../../../lib/session/types.ts';
import type { ColdThreadStore } from '../../../lib/thread/cold-store.ts';
import type { ThreadRedis as Redis } from '../../../lib/thread/types.ts';
import { createThreadAdapter, type ThreadAdapter } from '../thread-ops.ts';
import { ADAPTER_ID } from './adapter-id.ts';
import {
  createOpenAiThreadManager,
  type OpenAiContent,
  type OpenAiThreadManagerHooks,
  storedItemId,
} from './thread-manager.ts';

import type { Responses } from 'openai/resources/responses/responses';

export type OpenAiThreadOps<TScope extends string = ''> = PrefixedThreadOps<
  ScopedPrefix<TScope, typeof ADAPTER_ID>,
  OpenAiContent
>;

export interface OpenAiAdapterConfig {
  redis: Redis;
  hooks?: OpenAiThreadManagerHooks;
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

/**
 * Tool response type accepted by the OpenAI adapter.
 *
 * The Responses API carries a `function_call_output` as a string, so a handler
 * returns text. Structured results are JSON-encoded by the thread manager.
 */
export type OpenAiToolResponse = string;

export type OpenAiAdapter = ThreadAdapter<
  typeof ADAPTER_ID,
  OpenAiContent,
  OpenAiToolResponse
>;

/**
 * Creates the OpenAI thread adapter: scoped thread operations to register as
 * Temporal activities on the worker, and `wrapHandler` for tool handlers.
 * Model calls go through `createOpenAiModelInvoker`, wrapped with
 * `createRunAgentActivity`.
 *
 * @example
 * ```typescript
 * import {
 *   createOpenAiAdapter,
 *   createOpenAiClient,
 *   createOpenAiModelInvoker,
 * } from 'zeitlich/adapters/thread/openai';
 * import { createRunAgentActivity } from 'zeitlich';
 *
 * const adapter = createOpenAiAdapter({ redis });
 * const invoker = createOpenAiModelInvoker({
 *   redis,
 *   client: createOpenAiClient({ provider: 'bedrock-mantle', awsRegion }),
 *   provider: 'bedrock-mantle',
 *   model: { 'bedrock-mantle': 'openai.gpt-6-astra' },
 * });
 *
 * export function createActivities(temporalClient: WorkflowClient) {
 *   return {
 *     ...adapter.createActivities('codingAgent'),
 *     ...createRunAgentActivity(temporalClient, invoker, 'codingAgent'),
 *   };
 * }
 * ```
 */
export function createOpenAiAdapter(
  config: OpenAiAdapterConfig,
): OpenAiAdapter {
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
    createManager: createOpenAiThreadManager,
    idOf: storedItemId,
    appendAgentMessage: (thread, id, message: Responses.Response, createdAt) =>
      thread.appendAssistantItems(id, message.output, createdAt),
  });
}
