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
  createGoogleGenAiModelInvoker,
  type GoogleGenAiModelInvokerConfig,
} from './model-invoker.ts';
import {
  createGoogleGenAiThreadManager,
  type GoogleGenAiContent,
  type GoogleGenAiThreadManagerHooks,
  storedContentId,
} from './thread-manager.ts';

import type {
  Content,
  GenerateContentConfig,
  GoogleGenAI,
  Part,
} from '@google/genai';

export type GoogleGenAiThreadOps<TScope extends string = ''> =
  PrefixedThreadOps<
    ScopedPrefix<TScope, typeof ADAPTER_ID>,
    GoogleGenAiContent
  >;

export interface GoogleGenAiAdapterConfig {
  redis: Redis;
  client?: GoogleGenAI;
  /** Default model name (e.g. 'gemini-2.5-flash'). If omitted, use `createModelInvoker()` */
  model?: string;
  hooks?: GoogleGenAiThreadManagerHooks;
  /**
   * Optional durable cold tier (e.g. S3, R2, GCS). When provided,
   * the session hydrates the thread on entry (`continue`/`fork`) and
   * flushes it on every exit path. When omitted, the adapter is
   * Redis-only and `hydrateThread`/`flushThread` activities are no-ops.
   */
  coldStore?: ColdThreadStore;
  /**
   * Redis TTL for the thread's keys; defaults to 90 days. Use a shorter
   * value (hours) with a cold tier.
   */
  ttlSeconds?: number;
  /**
   * Default generation config forwarded to every invoker the adapter
   * builds (`invoker` and `createModelInvoker`). `systemInstruction`,
   * `tools`, and `abortSignal` are managed by the invoker and override
   * any values set here.
   */
  generationConfig?: GenerateContentConfig;
  /**
   * Default server-side context caching config forwarded to every
   * invoker the adapter builds. See {@link createGoogleGenAiModelInvoker}.
   */
  cache?: GoogleGenAiModelInvokerConfig['cache'];
  /** Forwarded to every invoker. See {@link GoogleGenAiModelInvokerConfig.resolveContents}. */
  resolveContents?: GoogleGenAiModelInvokerConfig['resolveContents'];
  /** Forwarded to every invoker. See {@link GoogleGenAiModelInvokerConfig.checkResponse}. */
  checkResponse?: GoogleGenAiModelInvokerConfig['checkResponse'];
}

/**
 * Tool response type accepted by the Google GenAI adapter.
 *
 * Handlers can return:
 * - **`string`** — plain text, wrapped in a `functionResponse` part.
 * - **`Record<string, unknown>`** — structured object used as `functionResponse.response`.
 * - **`Part[]`** — text and media combined into one `functionResponse`.
 *   Text becomes the structured output, while `inlineData` and `fileData`
 *   become nested response parts.
 *
 * @example
 * ```typescript
 * adapter.wrapHandler(async (args) => ({
 *   toolResponse: [
 *     { text: "done" },
 *     { inlineData: { data: base64, mimeType: "image/png" } },
 *   ],
 *   data: null,
 * }));
 * ```
 */
export type GoogleGenAiToolResponse = string | Record<string, unknown> | Part[];

export interface GoogleGenAiAdapter
  extends ThreadAdapter<
    typeof ADAPTER_ID,
    GoogleGenAiContent,
    GoogleGenAiToolResponse
  > {
  /** Model invoker using the default model (only available when `model` was provided) */
  invoker: ModelInvoker<Content>;
  /** Create an invoker for a specific model name (for multi-model setups) */
  createModelInvoker(model: string, client: GoogleGenAI): ModelInvoker<Content>;
}

/**
 * Creates a Google GenAI adapter that bundles thread operations and model
 * invocation using the `@google/genai` SDK.
 *
 * Use `createActivities(scope)` to register scoped thread operations as
 * Temporal activities on the worker. The `invoker` (or invokers created via
 * `createModelInvoker`) should be wrapped with `createRunAgentActivity`.
 *
 * @example
 * ```typescript
 * import { createGoogleGenAiAdapter } from 'zeitlich/adapters/thread/google-genai';
 * import { createRunAgentActivity } from 'zeitlich';
 * import { GoogleGenAI } from '@google/genai';
 *
 * const client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
 * const adapter = createGoogleGenAiAdapter({ redis, client, model: 'gemini-2.5-flash' });
 *
 * export function createActivities(temporalClient: WorkflowClient) {
 *   return {
 *     ...adapter.createActivities("codingAgent"),
 *     ...createRunAgentActivity(temporalClient, adapter.invoker, "codingAgent"),
 *   };
 * }
 * ```
 *
 * @example Multi-agent worker (main + subagent share the adapter)
 * ```typescript
 * export function createActivities(temporalClient: WorkflowClient) {
 *   return {
 *     ...adapter.createActivities("codingAgent"),
 *     ...adapter.createActivities("researchAgent"),
 *     ...createRunAgentActivity(temporalClient, adapter.invoker, "codingAgent"),
 *     ...createRunAgentActivity(
 *       temporalClient,
 *       adapter.createModelInvoker('gemini-2.5-pro', client),
 *       "researchAgent",
 *     ),
 *   };
 * }
 * ```
 */
export function createGoogleGenAiAdapter(
  config: GoogleGenAiAdapterConfig,
): GoogleGenAiAdapter {
  const base = {
    redis: config.redis,
    ...(config.ttlSeconds !== undefined && { ttlSeconds: config.ttlSeconds }),
  };

  const makeInvoker = (
    model: string,
    client: GoogleGenAI,
  ): ModelInvoker<Content> =>
    createGoogleGenAiModelInvoker({
      ...base,
      client,
      model,
      hooks: config.hooks,
      ...(config.generationConfig !== undefined && {
        config: config.generationConfig,
      }),
      ...(config.cache !== undefined && { cache: config.cache }),
      ...(config.resolveContents !== undefined && {
        resolveContents: config.resolveContents,
      }),
      ...(config.checkResponse !== undefined && {
        checkResponse: config.checkResponse,
      }),
    });

  const invoker: ModelInvoker<Content> =
    config.model && config.client
      ? makeInvoker(config.model, config.client)
      : () => {
          throw new Error(
            'No default model provided to createGoogleGenAiAdapter. ' +
              'Either pass `model` in the config or use `createModelInvoker(model)` instead.',
          );
        };

  return {
    ...createThreadAdapter({
      ...base,
      adapterId: ADAPTER_ID,
      ...(config.coldStore && { coldStore: config.coldStore }),
      ...(config.hooks?.onForkPrepareThread && {
        onForkPrepareThread: config.hooks.onForkPrepareThread,
      }),
      ...(config.hooks?.onForkTransform && {
        onForkTransform: config.hooks.onForkTransform,
      }),
      createManager: createGoogleGenAiThreadManager,
      idOf: storedContentId,
      appendAgentMessage: (thread, id, message: Content, createdAt) =>
        thread.appendModelContent(
          id,
          message.parts ?? [],
          createdAt ? { createdAt } : undefined,
        ),
    }),
    invoker,
    createModelInvoker: makeInvoker,
  };
}
