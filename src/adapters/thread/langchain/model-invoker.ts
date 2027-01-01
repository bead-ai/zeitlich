import { toApplicationFailure } from '../../../errors-temporal/index.ts';
import {
  getActivityContext,
  recordBilledUsage,
} from '../../../lib/activity.ts';
import type {
  AgentResponse,
  ModelInvokerConfig,
} from '../../../lib/model/index.ts';
import { startModelCall } from '../../../lib/observability/model-metrics.ts';
import type { ThreadRedis as Redis } from '../../../lib/thread/types.ts';
import type { TokenUsage } from '../../../lib/types.ts';
import { classifyThrow } from '../../../shared/errors/index.ts';
import type { IntegrationSource } from '../../../shared/metrics.ts';
import {
  createLangChainThreadManager,
  type LangChainThreadManagerHooks,
  type StoredMessage,
} from './thread-manager.ts';

import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { AIMessageChunk } from '@langchain/core/messages';
import { CancelledFailure } from '@temporalio/common';
import { randomUUID } from 'node:crypto';

const SOURCE = 'langchain' satisfies IntegrationSource;

const HEARTBEAT_INTERVAL_MS = 30_000;

// `any` is what LangChain itself uses for a model with any call options.
// biome-ignore lint/suspicious/noExplicitAny: LangChain's own type for it
export type LangChainChatModel = BaseChatModel<any>;

export interface LangChainModelInvokerConfig<
  TModel extends LangChainChatModel = LangChainChatModel,
> {
  redis: Redis;
  model: TModel;
  hooks?: LangChainThreadManagerHooks;
  /**
   * Redis TTL for the thread's keys; defaults to 90 days. Use a shorter
   * value (hours) with a cold tier.
   */
  ttlSeconds?: number;
}

/** The model's own id, which each integration names differently. */
function modelName(model: LangChainChatModel): string {
  const { model: id, modelName: name } = model as {
    model?: unknown;
    modelName?: unknown;
  };
  if (typeof id === 'string') return id;
  if (typeof name === 'string') return name;
  return model._llmType();
}

/**
 * LangChain's `input_tokens` counts the tokens `input_token_details` reports as
 * read from and written to the cache, so both are split out. Counts found only
 * in the provider's own usage are not in it, so those are added alongside.
 */
function toTokenUsage(response: AIMessageChunk): TokenUsage {
  const usage = response.usage_metadata;
  const details = usage?.input_token_details;
  const provider = (response.response_metadata?.usage ?? {}) as {
    cacheReadInputTokens?: number;
    cacheWriteInputTokens?: number;
  };
  const cached = (details?.cache_read ?? 0) + (details?.cache_creation ?? 0);
  return {
    inputTokens: usage && Math.max(0, usage.input_tokens - cached),
    outputTokens: usage?.output_tokens,
    reasonTokens: usage?.output_token_details?.reasoning,
    cachedWriteTokens:
      details?.cache_creation || provider.cacheWriteInputTokens,
    cachedReadTokens: details?.cache_read || provider.cacheReadInputTokens,
  };
}

/**
 * Creates a LangChain-based model invoker that satisfies the generic
 * `ModelInvoker<StoredMessage>` contract.
 *
 * Uses interval-based Temporal heartbeats during model.invoke() to keep
 * long-running LLM calls visible to the scheduler. LangChain's streaming
 * chunk accumulation is unreliable across providers (e.g. reasoning_content
 * blocks don't merge correctly), so we use invoke() for correctness.
 * The response is saved inside the model activity before returning.
 *
 * A session's `outputSchema` is not passed to the model, because LangChain has
 * no option for it that every integration takes. The session still validates
 * the answer against it.
 *
 * @example
 * ```typescript
 * import { createLangChainModelInvoker } from 'zeitlich/adapters/thread/langchain';
 * import { createRunAgentActivity } from 'zeitlich';
 * import { ChatAnthropic } from '@langchain/anthropic';
 *
 * const model = new ChatAnthropic({ model: "claude-sonnet-4-6" });
 * const invoker = createLangChainModelInvoker({ redis, model });
 *
 * return { ...createRunAgentActivity(client, invoker, "myAgent") };
 * ```
 */
export function createLangChainModelInvoker<
  TModel extends LangChainChatModel = LangChainChatModel,
>({ redis, model, hooks, ttlSeconds }: LangChainModelInvokerConfig<TModel>) {
  return async function invokeModel(
    config: ModelInvokerConfig,
  ): Promise<AgentResponse<StoredMessage>> {
    const {
      threadId,
      threadKey,
      agentName,
      state,
      metadata,
      assistantMessageId,
    } = config;
    const { heartbeat, signal } = getActivityContext();

    const thread = createLangChainThreadManager({
      redis,
      threadId,
      key: threadKey,
      hooks,
      ...(ttlSeconds !== undefined && { ttlSeconds }),
    });

    // Truncate the thread starting at the id the assistant message
    // will be stored under. No-op on the first attempt; on rewind
    // retry / Temporal reset it wipes the prior attempt's assistant
    // + tool results so the LLM sees the original pre-call state.
    await thread.truncateFromId(assistantMessageId);
    const { messages } = await thread.prepareForInvocation({
      systemPrompt: state.systemPrompt,
    });

    const requestedModel = `${SOURCE}:${modelName(model)}`;
    const finishCall = startModelCall(SOURCE, config, requestedModel);
    const heartbeatTimer = heartbeat
      ? setInterval(() => heartbeat(), HEARTBEAT_INTERVAL_MS)
      : undefined;

    let response: AIMessageChunk;
    try {
      response = await model.invoke(messages, {
        runName: agentName,
        runId: randomUUID(),
        metadata: { thread_id: `${agentName}-${threadId}`, ...metadata },
        tools: state.tools,
        signal,
      });
    } catch (error) {
      if (signal?.aborted) {
        finishCall('cancelled');
        throw new CancelledFailure(
          'LangChain model call aborted',
          undefined,
          error instanceof Error ? error : undefined,
        );
      }
      const failure = classifyThrow(error, { source: SOURCE });
      finishCall(failure?.kind ?? 'defect');
      if (failure) throw toApplicationFailure(failure);
      throw error;
    } finally {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
    }

    const usage = toTokenUsage(response);
    const served = response.response_metadata?.model_name;
    const servedModel =
      typeof served === 'string' ? `${SOURCE}:${served}` : requestedModel;
    finishCall('ok', usage, servedModel);

    const dict = response.toDict();
    const createdAt = new Date().toISOString();
    const message: StoredMessage = {
      ...dict,
      data: { ...dict.data, id: assistantMessageId },
      createdAt,
    };
    try {
      await thread.append([message]);
    } catch (error) {
      // The retry calls the model again, so this answer is billed for nothing.
      recordBilledUsage(servedModel, usage);
      throw error;
    }

    return {
      resultAppended: true,
      createdAt,
      message,
      ...(typeof response.text === 'string' && { text: response.text }),
      rawToolCalls: (response.tool_calls ?? []).map((toolCall) => ({
        id: toolCall.id,
        name: toolCall.name,
        args: toolCall.args,
      })),
      usage,
      model: servedModel,
    };
  };
}

/**
 * Standalone function for one-shot LangChain model invocation.
 * Convenience wrapper around createLangChainModelInvoker for cases where
 * you don't need to reuse the invoker.
 */
export async function invokeLangChainModel<
  TModel extends LangChainChatModel = LangChainChatModel,
>({
  config,
  ...invokerConfig
}: LangChainModelInvokerConfig<TModel> & {
  config: ModelInvokerConfig;
}): Promise<AgentResponse<StoredMessage>> {
  return createLangChainModelInvoker(invokerConfig)(config);
}
