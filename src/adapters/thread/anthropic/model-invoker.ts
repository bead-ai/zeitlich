import { toApplicationFailure } from '../../../errors-temporal/index.ts';
import {
  classifyAnthropicResponse,
  classifyLlmThrow,
  LlmTruncated,
  unusableAnthropicResponse,
} from '../../../shared/errors/index.ts';
import type { IntegrationSource } from '../../../shared/metrics.ts';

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
import { toStrictInputSchema } from '../../../lib/tool-router/strict-schema.ts';
import type {
  SerializableToolDefinition,
  TokenUsage,
} from '../../../lib/types.ts';
import { cacheControlFromMarker, liftCachePoints } from './cache-point.ts';
import {
  type AnthropicMessagesClient,
  type AnthropicModelSpec,
  type AnthropicProvider,
  DEFAULT_ANTHROPIC_PROVIDER,
  resolveAnthropicModel,
} from './client.ts';
import {
  type AnthropicPromptCacheConfig,
  addPromptCacheControl,
  promptCacheOptionsForCall,
  resolvePromptCacheOptions,
} from './prompt-cache.ts';
import {
  type AnthropicThreadManagerHooks,
  createAnthropicThreadManager,
} from './thread-manager.ts';

const SOURCE = 'anthropic' satisfies IntegrationSource;

import type Anthropic from '@anthropic-ai/sdk';
import { CancelledFailure } from '@temporalio/common';

export interface AnthropicModelInvokerConfig {
  redis: Redis;
  client: AnthropicMessagesClient;
  /**
   * Model id, or one id per provider. A per-provider spec must carry an
   * entry for {@link AnthropicModelInvokerConfig.provider}.
   */
  model: AnthropicModelSpec;
  /**
   * Managed route `client` talks to. Only selects which id a per-provider
   * `model` resolves to; the client itself already knows where it points.
   * Defaults to `bedrock`.
   */
  provider?: AnthropicProvider;
  /** Maximum tokens to generate. Defaults to 16384. */
  maxTokens?: number;
  /**
   * Extended-thinking configuration, forwarded verbatim as the request's
   * `thinking` field. Omitted from the request when unset, leaving the
   * model's own default in place.
   */
  thinking?: Anthropic.Messages.ThinkingConfigParam;
  /**
   * Output configuration (reasoning effort, structured-output format),
   * forwarded verbatim as the request's `output_config` field.
   */
  outputConfig?: Anthropic.Messages.OutputConfig;
  /**
   * Beta features every invocation opts into, sent as the `anthropic-beta`
   * header. The Bedrock SDK moves the header into the request body; Vertex
   * forwards it as is.
   */
  betas?: readonly string[];
  /**
   * Server-side context editing and compaction, sent as the request's
   * `context_management` with the betas its edits need. Set, the call goes
   * through the beta Messages API.
   */
  contextManagement?: AnthropicContextManagement;
  /**
   * Controls Anthropic/Bedrock-compatible prompt caching. Defaults to enabled
   * with an explicit 5 minute TTL. Set to `false` to disable.
   */
  promptCache?: AnthropicPromptCacheConfig;
  hooks?: AnthropicThreadManagerHooks;
  /**
   * Sees the whole request (system prompt, tools and messages) before the
   * prompt cache is marked, and returns the one to send.
   */
  onPrepareRequest?: (
    request: AnthropicRequest,
  ) => AnthropicRequest | Promise<AnthropicRequest>;
  /**
   * Redis TTL for the thread's keys; defaults to 90 days. Use a shorter
   * value (hours) with a cold tier.
   */
  ttlSeconds?: number;
}

/**
 * Edits that clear old tool uses or thinking, or compact the conversation once
 * it reaches a trigger. A compaction never pauses the turn: the session can
 * only continue from a complete answer.
 */
export interface AnthropicContextManagement {
  edits?: Array<
    | Anthropic.Beta.Messages.BetaClearToolUses20250919Edit
    | Anthropic.Beta.Messages.BetaClearThinking20251015Edit
    | Omit<
        Anthropic.Beta.Messages.BetaCompact20260112Edit,
        'pause_after_compaction'
      >
  >;
}

const CONTEXT_EDITING_BETA = 'context-management-2025-06-27';
const COMPACTION_BETA = 'compact-2026-01-12';

function requestBetas(
  betas: readonly string[] | undefined,
  contextManagement: AnthropicContextManagement | undefined,
): string[] {
  const needed = (contextManagement?.edits ?? []).map((edit) =>
    edit.type === 'compact_20260112' ? COMPACTION_BETA : CONTEXT_EDITING_BETA,
  );
  return [...new Set([...(betas ?? []), ...needed])];
}

/** The events and final message the GA and beta streams share. */
interface AnthropicStream
  extends AsyncIterable<
    | Anthropic.Messages.RawMessageStreamEvent
    | Anthropic.Beta.Messages.BetaRawMessageStreamEvent
  > {
  finalMessage(): Promise<
    Anthropic.Messages.Message | Anthropic.Beta.Messages.BetaMessage
  >;
}

export interface AnthropicRequest {
  system?: string | Anthropic.TextBlockParam[];
  tools?: Anthropic.Messages.Tool[];
  messages: Anthropic.MessageParam[];
}

export function toAnthropicTools(
  tools: SerializableToolDefinition[],
): Anthropic.Messages.Tool[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: (t.strict
      ? toStrictInputSchema(t.schema, t.name)
      : t.schema) as Anthropic.Messages.Tool.InputSchema,
    ...(t.strict && { strict: true }),
  }));
}

function isCompleteJson(text: string | undefined): boolean {
  if (!text) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Coerce `state.systemPrompt` into the Anthropic `system` field. Empty /
 * whitespace-only strings and empty arrays are treated as unset so the
 * thread-stored system message (from `appendSystemPrompt: true`) remains
 * the fallback.
 */
export function toAnthropicSystem(
  value: unknown,
): string | Anthropic.Messages.TextBlockParam[] | undefined {
  if (typeof value === 'string') {
    return value.trim() === '' ? undefined : value;
  }
  if (Array.isArray(value) && value.length > 0) {
    // The thread-prepare rewrite does not see this live prompt, so its
    // breakpoints are lifted here, at the TTL each marker asks for.
    const lifted = liftCachePoints(
      value,
      cacheControlFromMarker,
    ) as Anthropic.Messages.TextBlockParam[];
    return lifted.length > 0 ? lifted : undefined;
  }
  return undefined;
}

/** The session's answer schema as `output_config.format`, beside any effort set. */
function withOutputFormat(
  outputConfig: Anthropic.Messages.OutputConfig | undefined,
  outputFormat: Record<string, unknown> | undefined,
): Anthropic.Messages.OutputConfig | undefined {
  if (!outputFormat) return outputConfig;
  return {
    ...outputConfig,
    format: {
      type: 'json_schema',
      schema: toStrictInputSchema(outputFormat, 'output'),
    },
  };
}

function anthropicText(message: Anthropic.Message): string {
  return message.content
    .filter((block): block is Anthropic.TextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('');
}

/**
 * Creates an Anthropic model invoker that satisfies the generic
 * `ModelInvoker<Anthropic.Messages.Message>` contract.
 *
 * Internally streams the response and emits Temporal heartbeats on each
 * event so that long-running LLM calls remain visible to the scheduler.
 * The response is saved to the thread before the activity returns.
 *
 * @example
 * ```typescript
 * import {
 *   createAnthropicClient,
 *   createAnthropicModelInvoker,
 * } from 'zeitlich/adapters/thread/anthropic';
 * import { createRunAgentActivity } from 'zeitlich';
 *
 * const client = createAnthropicClient({ provider: 'bedrock' });
 * const invoker = createAnthropicModelInvoker({
 *   redis,
 *   client,
 *   provider: 'bedrock',
 *   model: {
 *     bedrock: 'global.anthropic.claude-sonnet-4-6',
 *     vertex: 'claude-sonnet-4-6@20260115',
 *   },
 * });
 *
 * return { ...createRunAgentActivity(client, invoker, "myAgent") };
 * ```
 */
export function createAnthropicModelInvoker({
  redis,
  client,
  model,
  provider = DEFAULT_ANTHROPIC_PROVIDER,
  maxTokens = 16384,
  thinking,
  outputConfig,
  betas,
  contextManagement,
  promptCache,
  hooks,
  onPrepareRequest,
  ttlSeconds,
}: AnthropicModelInvokerConfig) {
  // Resolved eagerly so a model spec missing the active provider's id fails
  // when the worker wires its activities, not mid-workflow on first call.
  const resolvedModel = resolveAnthropicModel(model, provider);
  const betaMessages = client.beta?.messages;
  if (contextManagement && !betaMessages) {
    throw new Error(
      'contextManagement needs a client with the beta Messages API (client.beta.messages).',
    );
  }
  const headerBetas = requestBetas(betas, contextManagement);
  const openStream = (
    params: Anthropic.MessageCreateParams,
    options: { signal?: AbortSignal; headers?: Record<string, string> },
  ): AnthropicStream =>
    contextManagement && betaMessages
      ? betaMessages.stream(
          {
            ...(params as Anthropic.Beta.Messages.MessageCreateParams),
            context_management: contextManagement,
          },
          options,
        )
      : client.messages.stream(params, options);

  return async function invokeModel(
    config: ModelInvokerConfig,
  ): Promise<AgentResponse<Anthropic.Messages.Message>> {
    const { threadId, threadKey, state, assistantMessageId } = config;
    const { heartbeat, signal } = getActivityContext();

    const thread = createAnthropicThreadManager({
      redis,
      threadId,
      key: threadKey,
      hooks,
      ...(ttlSeconds !== undefined && { ttlSeconds }),
    });
    // Truncate the thread starting at the id the assistant message
    // will be stored under. On the happy path this is a no-op; on a
    // rewind retry or a Temporal workflow reset it wipes the prior
    // attempt's assistant + tool results so the LLM sees the same
    // pre-call state that it saw originally.
    await thread.truncateFromId(assistantMessageId);
    const prepared = await thread.prepareForInvocation();

    // Prefer the live prompt from agent state over a system message stored
    // on the thread. `appendSystemPrompt: false` never writes one, and a
    // fork would otherwise keep the source thread's prompt instead of the
    // one this run set in `initialState`.
    const systemFromState = toAnthropicSystem(state.systemPrompt);
    const anthropicTools = toAnthropicTools(state.tools);
    const preparedPayload = {
      ...prepared,
      ...(systemFromState !== undefined ? { system: systemFromState } : {}),
      ...(anthropicTools.length > 0 ? { tools: anthropicTools } : {}),
    };
    const request = onPrepareRequest
      ? await onPrepareRequest(preparedPayload)
      : preparedPayload;
    const cacheOptions = resolvePromptCacheOptions(promptCache);
    const payload = cacheOptions
      ? addPromptCacheControl(
          request,
          promptCacheOptionsForCall(cacheOptions, config),
        )
      : request;

    const effectiveOutputConfig = withOutputFormat(
      outputConfig,
      state.outputFormat,
    );
    const params: Anthropic.MessageCreateParams = {
      model: resolvedModel,
      max_tokens: maxTokens,
      messages: payload.messages,
      ...(payload.system ? { system: payload.system } : {}),
      ...(payload.tools ? { tools: payload.tools } : {}),
      ...(thinking ? { thinking } : {}),
      ...(effectiveOutputConfig
        ? { output_config: effectiveOutputConfig }
        : {}),
    };

    const requestOptions = {
      signal,
      ...(headerBetas.length > 0
        ? { headers: { 'anthropic-beta': headerBetas.join(',') } }
        : {}),
    };

    let response: Anthropic.Messages.Message;
    let appliedEdits:
      | Anthropic.Beta.Messages.BetaContextManagementResponse
      | undefined;
    let iterations: Anthropic.Beta.Messages.BetaIterationsUsage | undefined;
    // Raw streamed input per tool call: `finalMessage()` parses partial JSON
    // leniently, so only this text shows whether a call finished.
    const streamedToolInput = new Map<number, string>();
    const finishCall = startModelCall(
      SOURCE,
      config,
      `${provider}:${resolvedModel}`,
    );
    try {
      const stream = openStream(params, requestOptions);

      for await (const event of stream) {
        if (signal?.aborted) {
          throw new Error('Anthropic stream aborted');
        }
        heartbeat?.();
        if (
          event.type === 'content_block_delta' &&
          event.delta.type === 'input_json_delta'
        ) {
          streamedToolInput.set(
            event.index,
            (streamedToolInput.get(event.index) ?? '') +
              event.delta.partial_json,
          );
        }
      }

      const final = await stream.finalMessage();
      if ('context_management' in final) {
        appliedEdits = final.context_management ?? undefined;
        iterations = final.usage.iterations ?? undefined;
      }
      // A beta message can carry blocks the GA types don't name (compaction);
      // they are stored and sent back verbatim.
      response = final as Anthropic.Messages.Message;
    } catch (error) {
      // Cancellation first, and never counted: it is not a call outcome.
      if (signal?.aborted) {
        finishCall('cancelled');
        throw new CancelledFailure(
          'Anthropic stream aborted',
          undefined,
          error instanceof Error ? error : undefined,
        );
      }
      const failure = classifyLlmThrow(error, { source: SOURCE });
      finishCall(failure?.kind ?? 'defect');
      if (failure) throw toApplicationFailure(failure);
      throw error;
    }

    if (signal?.aborted) {
      finishCall('cancelled');
      throw new CancelledFailure('Anthropic stream aborted');
    }

    // A refusal arrives on a successful message, so no catch can see it. A
    // truncation is not one of them — the turn's complete tool calls are still
    // in `response.content` for the session to act on.
    const servedModel = `${provider}:${response.model || resolvedModel}`;
    const usage = toAnthropicUsage(response.usage, iterations);
    const unusable = unusableAnthropicResponse(response, { source: SOURCE });
    finishCall(unusable?.kind ?? 'ok', usage, servedModel);
    if (unusable) {
      recordBilledUsage(servedModel, usage);
      throw toApplicationFailure(unusable);
    }

    const toolCalls = response.content.filter(
      (block): block is Anthropic.Messages.ToolUseBlock =>
        block.type === 'tool_use',
    );
    // A turn cut off at its output limit was writing its last block, so only
    // that block can be a tool call with partial input.
    const lastIndex = response.content.length - 1;
    const lastBlock = response.content[lastIndex];
    const cutOffCall =
      classifyAnthropicResponse(response, { source: SOURCE }) instanceof
        LlmTruncated &&
      lastBlock?.type === 'tool_use' &&
      !isCompleteJson(streamedToolInput.get(lastIndex))
        ? lastBlock
        : undefined;

    const createdAt = new Date().toISOString();
    try {
      await thread.appendAssistantMessage(
        assistantMessageId,
        response.content,
        {
          usage,
          model: servedModel,
          createdAt,
          ...(appliedEdits && { contextManagement: appliedEdits }),
        },
      );
    } catch (error) {
      if (signal?.aborted) {
        throw new CancelledFailure(
          'Anthropic stream aborted',
          undefined,
          error instanceof Error ? error : undefined,
        );
      }
      // The retry calls the model again, so this answer is billed for nothing.
      recordBilledUsage(servedModel, usage);
      throw error;
    }

    return {
      resultAppended: true,
      createdAt,
      message: response,
      text: anthropicText(response),
      rawToolCalls: toolCalls.map((tc) => ({
        id: tc.id,
        name: tc.name,
        args: (tc.input as Record<string, unknown> | undefined) ?? {},
        ...(tc === cutOffCall && { incomplete: true }),
      })),
      usage,
      model: servedModel,
    };
  };
}

/**
 * Anthropic's counts already have the normalized meanings: `input_tokens`
 * excludes cache reads and writes, and `output_tokens` includes thinking.
 * A compaction's own call is billed but left out of the top-level counts, so
 * it is added from `iterations`.
 */
export function toAnthropicUsage(
  usage: Anthropic.Messages.Usage,
  iterations?: Anthropic.Beta.Messages.BetaIterationsUsage,
): TokenUsage {
  const message: TokenUsage = {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cachedWriteTokens: usage.cache_creation_input_tokens ?? undefined,
    cachedWrite1hTokens:
      usage.cache_creation?.ephemeral_1h_input_tokens ?? undefined,
    cachedReadTokens: usage.cache_read_input_tokens ?? undefined,
    reasonTokens: usage.output_tokens_details?.thinking_tokens ?? undefined,
  };
  const compactions = (iterations ?? []).filter(
    (entry): entry is Anthropic.Beta.Messages.BetaCompactionIterationUsage =>
      entry.type === 'compaction',
  );
  if (compactions.length === 0) return message;
  const sum = (count: (entry: (typeof compactions)[number]) => number) =>
    compactions.reduce((total, entry) => total + count(entry), 0);
  const plus = (base: number | undefined, extra: number) =>
    base === undefined && extra === 0 ? undefined : (base ?? 0) + extra;
  return {
    inputTokens: (message.inputTokens ?? 0) + sum((e) => e.input_tokens),
    outputTokens: (message.outputTokens ?? 0) + sum((e) => e.output_tokens),
    cachedWriteTokens: plus(
      message.cachedWriteTokens,
      sum((e) => e.cache_creation_input_tokens),
    ),
    cachedWrite1hTokens: plus(
      message.cachedWrite1hTokens,
      sum((e) => e.cache_creation?.ephemeral_1h_input_tokens ?? 0),
    ),
    cachedReadTokens: plus(
      message.cachedReadTokens,
      sum((e) => e.cache_read_input_tokens),
    ),
    reasonTokens: message.reasonTokens,
    // The context the answer was written from is the compacted one.
    promptTokens:
      (message.inputTokens ?? 0) +
      (message.cachedReadTokens ?? 0) +
      (message.cachedWriteTokens ?? 0),
  };
}

/**
 * Standalone function for one-shot Anthropic model invocation.
 * Convenience wrapper around createAnthropicModelInvoker for cases
 * where you don't need to reuse the invoker.
 */
export async function invokeAnthropicModel({
  redis,
  client,
  model,
  provider,
  maxTokens,
  thinking,
  outputConfig,
  betas,
  contextManagement,
  promptCache,
  hooks,
  ttlSeconds,
  config,
}: {
  redis: Redis;
  client: AnthropicMessagesClient;
  model: AnthropicModelSpec;
  provider?: AnthropicProvider;
  maxTokens?: number;
  thinking?: Anthropic.Messages.ThinkingConfigParam;
  outputConfig?: Anthropic.Messages.OutputConfig;
  betas?: readonly string[];
  contextManagement?: AnthropicContextManagement;
  promptCache?: AnthropicPromptCacheConfig;
  hooks?: AnthropicThreadManagerHooks;
  ttlSeconds?: number;
  config: ModelInvokerConfig;
}): Promise<AgentResponse<Anthropic.Messages.Message>> {
  const invoker = createAnthropicModelInvoker({
    redis,
    client,
    model,
    ...(provider !== undefined && { provider }),
    maxTokens,
    ...(thinking !== undefined && { thinking }),
    ...(outputConfig !== undefined && { outputConfig }),
    ...(betas !== undefined && { betas }),
    ...(contextManagement !== undefined && { contextManagement }),
    promptCache,
    hooks,
    ...(ttlSeconds !== undefined && { ttlSeconds }),
  });
  return invoker(config);
}
