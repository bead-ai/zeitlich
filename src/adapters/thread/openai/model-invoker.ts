import { toApplicationFailure } from '../../../errors-temporal/index.ts';
import {
  classifyOpenAiThrow,
  LlmEmptyResponse,
  unusableOpenAiResponse,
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
import {
  stripOptionalNulls,
  toStrictInputSchema,
} from '../../../lib/tool-router/strict-schema.ts';
import type {
  SerializableToolDefinition,
  TokenUsage,
} from '../../../lib/types.ts';
import {
  DEFAULT_OPENAI_PROVIDER,
  type OpenAiModelSpec,
  type OpenAiProvider,
  type OpenAiResponsesClient,
  resolveOpenAiModel,
} from './client.ts';
import {
  createOpenAiThreadManager,
  type OpenAiThreadManagerHooks,
} from './thread-manager.ts';

const SOURCE = 'openai' satisfies IntegrationSource;

import { CancelledFailure } from '@temporalio/common';
import type { Responses } from 'openai/resources/responses/responses';

export interface OpenAiModelInvokerConfig {
  redis: Redis;
  client: OpenAiResponsesClient;
  /**
   * Model id, or one id per provider. A per-provider spec must carry an entry
   * for {@link OpenAiModelInvokerConfig.provider}.
   */
  model: OpenAiModelSpec;
  /**
   * Managed route `client` talks to. Only selects which id a per-provider
   * `model` resolves to; the client itself already knows where it points.
   * Defaults to `bedrock-mantle`.
   */
  provider?: OpenAiProvider;
  /** Maximum tokens to generate, forwarded as `max_output_tokens`. */
  maxOutputTokens?: number;
  /**
   * Reasoning configuration, forwarded verbatim. Omitted from the request when
   * unset, leaving the model's own default in place.
   */
  reasoning?: Responses.ResponseCreateParams['reasoning'];
  /**
   * How long the model's reasoning and output items are retained server-side
   * for the next turn to reference. `false` sends the whole thread every turn.
   */
  store?: boolean;
  /**
   * Prompt caching. On by default: every request carries the thread id as
   * `prompt_cache_key`, so turns of one thread are routed to the same cache.
   * `ttl` sets the minimum lifetime of what a request writes. `false` turns
   * caching off.
   */
  promptCache?: false | OpenAiPromptCacheConfig;
  hooks?: OpenAiThreadManagerHooks;
  /**
   * Sees the whole request (instructions, tools and input) before it is sent,
   * and returns the one to send.
   */
  onPrepareRequest?: (
    request: OpenAiRequest,
  ) => OpenAiRequest | Promise<OpenAiRequest>;
  /**
   * Redis TTL for the thread's keys; defaults to 90 days. Use a shorter value
   * (hours) with a cold tier.
   */
  ttlSeconds?: number;
}

export interface OpenAiRequest {
  instructions?: string;
  tools: Responses.FunctionTool[];
  input: Responses.ResponseInputItem[];
}

export interface OpenAiPromptCacheConfig {
  /** Minimum lifetime of the cache entries a request writes. Defaults to `30m`. */
  ttl?: '30m' | '12h';
}

/**
 * The request's caching fields. The API's default `implicit` mode places a
 * breakpoint at the end of the prompt itself, so no breakpoint is marked here.
 * `explicit` mode with no breakpoints is how a request opts out.
 */
function toPromptCacheParams(
  promptCache: false | OpenAiPromptCacheConfig | undefined,
  threadId: string,
): Pick<
  Responses.ResponseCreateParamsStreaming,
  'prompt_cache_key' | 'prompt_cache_options'
> {
  if (promptCache === false) {
    return { prompt_cache_options: { mode: 'explicit' } };
  }
  return {
    prompt_cache_key: threadId,
    ...(promptCache?.ttl !== undefined && {
      prompt_cache_options: { ttl: promptCache.ttl },
    }),
  };
}

function toOpenAiTools(
  tools: SerializableToolDefinition[],
): Responses.FunctionTool[] {
  return tools.map((t) => {
    const schema = t.schema;
    return {
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.strict
        ? toStrictInputSchema(schema, t.name, { allRequired: true })
        : schema,
      // The Responses API defaults this to true, which rejects any schema that
      // is not closed and fully required, so only opted-in tools send it.
      strict: t.strict === true,
    };
  });
}

/**
 * Coerce `state.systemPrompt` into the Responses `instructions` field. Empty /
 * whitespace-only values are treated as unset so the thread-stored system
 * message (from `appendSystemPrompt: true`) remains the fallback.
 *
 * An array is joined rather than lifted: `instructions` is a plain string, so
 * the Bedrock Converse cache-point blocks a shared prompt may carry have no
 * representation here and are dropped.
 */
function toOpenAiInstructions(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value.trim() === '' ? undefined : value;
  }
  if (Array.isArray(value)) {
    const text = value
      .map((block) =>
        typeof block === 'object' &&
        block !== null &&
        'text' in block &&
        typeof (block as { text: unknown }).text === 'string'
          ? (block as { text: string }).text
          : '',
      )
      .filter((part) => part !== '')
      .join('\n\n');
    return text === '' ? undefined : text;
  }
  return undefined;
}

/**
 * The Responses API copies the request onto the completed object.
 * `instructions` is the system prompt and `tools` is every tool schema —
 * both already live in agent state, and both are large enough to bloat
 * Temporal history if they ride back on the activity result.
 */
function stripRequestEcho(response: Responses.Response): Responses.Response {
  return { ...response, instructions: null, tools: [] };
}

function parseArguments(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    // A malformed argument string is the model's error, not the transport's.
    // Handing back `{}` lets the tool router raise `LlmSchemaInvalid`, which
    // re-rolls the turn, instead of failing the activity as a defect.
    return {};
  }
}

/**
 * The answer's text. Under a strict answer schema an optional field comes
 * back as `null`, so it is removed again before the session validates it.
 */
function answerText(
  response: Responses.Response,
  outputFormat: Record<string, unknown> | undefined,
): string {
  const text = response.output
    .flatMap((item) => (item.type === 'message' ? item.content : []))
    .flatMap((part) => (part.type === 'output_text' ? [part.text] : []))
    .join('');
  if (!outputFormat) return text;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? JSON.stringify(
          stripOptionalNulls(parsed as Record<string, unknown>, outputFormat),
        )
      : text;
  } catch {
    // Not JSON: the session reports it to the model as a schema failure.
    return text;
  }
}

function argumentsFor(
  call: Responses.ResponseFunctionToolCall,
  strictSchema: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const args = parseArguments(call.arguments);
  return strictSchema ? stripOptionalNulls(args, strictSchema) : args;
}

/**
 * Creates an OpenAI model invoker that satisfies the generic
 * `ModelInvoker<Responses.Response>` contract.
 *
 * Internally streams the response and emits Temporal heartbeats on each event
 * so that long-running LLM calls remain visible to the scheduler. The response
 * is saved inside the model activity before returning.
 *
 * @example
 * ```typescript
 * import {
 *   createOpenAiClient,
 *   createOpenAiModelInvoker,
 * } from 'zeitlich/adapters/thread/openai';
 * import { createRunAgentActivity } from 'zeitlich';
 *
 * const client = createOpenAiClient({
 *   provider: 'bedrock-mantle',
 *   awsRegion: 'us-east-1',
 * });
 * const invoker = createOpenAiModelInvoker({
 *   redis,
 *   client,
 *   provider: 'bedrock-mantle',
 *   model: { 'bedrock-mantle': 'openai.gpt-6-astra' },
 * });
 *
 * return { ...createRunAgentActivity(client, invoker, 'myAgent') };
 * ```
 */
export function createOpenAiModelInvoker({
  redis,
  client,
  model,
  provider = DEFAULT_OPENAI_PROVIDER,
  maxOutputTokens,
  reasoning,
  store,
  promptCache,
  hooks,
  onPrepareRequest,
  ttlSeconds,
}: OpenAiModelInvokerConfig) {
  // Resolved eagerly so a model spec missing the active provider's id fails
  // when the worker wires its activities, not mid-workflow on first call.
  const resolvedModel = resolveOpenAiModel(model, provider);

  return async function invokeModel(
    config: ModelInvokerConfig,
  ): Promise<AgentResponse<Responses.Response>> {
    const { threadId, threadKey, state, assistantMessageId } = config;
    const { heartbeat, signal } = getActivityContext();

    const thread = createOpenAiThreadManager({
      redis,
      threadId,
      key: threadKey,
      hooks,
      ...(ttlSeconds !== undefined && { ttlSeconds }),
    });
    // Truncate the thread starting at the id the assistant message will be
    // stored under. On the happy path this is a no-op; on a rewind retry or a
    // Temporal workflow reset it wipes the prior attempt's assistant + tool
    // results so the LLM sees the same pre-call state that it saw originally.
    await thread.truncateFromId(assistantMessageId);
    const prepared = await thread.prepareForInvocation();

    // Prefer the live prompt from agent state over a system message stored on
    // the thread. `appendSystemPrompt: false` never writes one, and a fork
    // would otherwise keep the source thread's prompt instead of the one this
    // run set in `initialState`.
    const systemInstructions =
      toOpenAiInstructions(state.systemPrompt) ?? prepared.instructions;
    const assembled: OpenAiRequest = {
      ...(systemInstructions !== undefined && {
        instructions: systemInstructions,
      }),
      tools: toOpenAiTools(state.tools),
      input: prepared.input,
    };
    const { instructions, tools, input } = onPrepareRequest
      ? await onPrepareRequest(assembled)
      : assembled;

    const params: Responses.ResponseCreateParamsStreaming = {
      model: resolvedModel,
      input,
      stream: true,
      // The thread is the source of truth and is replayed in full each turn,
      // so server-side retention would be a second, divergent copy of it.
      store: store ?? false,
      ...(instructions !== undefined && { instructions }),
      ...(tools.length > 0 && { tools }),
      ...(maxOutputTokens !== undefined && {
        max_output_tokens: maxOutputTokens,
      }),
      ...(reasoning && { reasoning }),
      ...toPromptCacheParams(promptCache, threadId),
      ...(state.outputFormat && {
        text: {
          format: {
            type: 'json_schema',
            name: 'output',
            strict: true,
            schema: toStrictInputSchema(state.outputFormat, 'output', {
              allRequired: true,
            }),
          },
        },
      }),
    };

    let response: Responses.Response | undefined;
    const finishCall = startModelCall(
      SOURCE,
      config,
      `${provider}:${resolvedModel}`,
    );
    try {
      const stream = await client.responses.create(params, { signal });

      for await (const event of stream) {
        heartbeat?.();
        if (
          event.type === 'response.completed' ||
          event.type === 'response.incomplete'
        ) {
          response = event.response;
        }
      }
    } catch (error) {
      // Cancellation first, and never counted: it is not a call outcome.
      if (signal?.aborted) {
        finishCall('cancelled');
        throw new CancelledFailure(
          'OpenAI stream aborted',
          undefined,
          error instanceof Error ? error : undefined,
        );
      }
      const failure = classifyOpenAiThrow(error, { source: SOURCE });
      finishCall(failure?.kind ?? 'defect');
      if (failure) throw toApplicationFailure(failure);
      throw error;
    }

    // A stream that ended without a terminal event carried no response at all.
    // Distinct from a response whose `output` is empty, which is a refusal the
    // classifier below reads.
    if (!response) {
      const empty = new LlmEmptyResponse(SOURCE);
      finishCall(empty.kind);
      throw toApplicationFailure(empty);
    }

    // A refusal arrives on a successful response, so no catch can see it. A
    // truncation is not one of them — the turn's complete tool calls are still
    // in `response.output` for the session to act on.
    const servedModel = `${provider}:${response.model || resolvedModel}`;
    const usage = toOpenAiUsage(response.usage);
    const unusable = unusableOpenAiResponse(response, { source: SOURCE });
    finishCall(unusable?.kind ?? 'ok', usage, servedModel);
    if (unusable) {
      recordBilledUsage(servedModel, usage);
      throw toApplicationFailure(unusable);
    }

    const toolCalls = response.output.filter(
      (item): item is Responses.ResponseFunctionToolCall =>
        item.type === 'function_call',
    );
    const strictSchemas = new Map(
      state.tools.filter((t) => t.strict).map((t) => [t.name, t.schema]),
    );

    const createdAt = new Date().toISOString();
    try {
      await thread.appendAssistantItems(
        assistantMessageId,
        response.output,
        createdAt,
      );
    } catch (error) {
      // The retry calls the model again, so this answer is billed for nothing.
      recordBilledUsage(servedModel, usage);
      throw error;
    }

    return {
      resultAppended: true,
      createdAt,
      message: stripRequestEcho(response),
      text: answerText(response, state.outputFormat),
      rawToolCalls: toolCalls.map((tc) => ({
        // `call_id` is what a `function_call_output` refers back to; `id` is
        // the item's own handle and is not accepted there.
        id: tc.call_id,
        name: tc.name,
        args: argumentsFor(tc, strictSchemas.get(tc.name)),
      })),
      usage,
      model: servedModel,
    };
  };
}

/**
 * OpenAI's `input_tokens` includes the tokens read from and written to the
 * cache, so both are split out to keep `inputTokens` to uncached input, as
 * the usage contract requires. Bedrock bills writes above the input rate.
 * `output_tokens` already includes reasoning.
 */
function toOpenAiUsage(usage: Responses.ResponseUsage | undefined): TokenUsage {
  if (!usage) return {};
  const cached = usage.input_tokens_details?.cached_tokens;
  const written = usage.input_tokens_details?.cache_write_tokens;
  return {
    inputTokens: usage.input_tokens - (cached ?? 0) - (written ?? 0),
    outputTokens: usage.output_tokens,
    cachedReadTokens: cached,
    ...(written !== undefined && { cachedWriteTokens: written }),
    reasonTokens: usage.output_tokens_details?.reasoning_tokens,
  };
}
