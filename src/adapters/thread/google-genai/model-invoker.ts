import { toApplicationFailure } from '../../../errors-temporal/index.ts';
import {
  classifyGeminiResponse,
  classifyLlmThrow,
  type Failure,
  LlmEmptyResponse,
  LlmRequestTimeout,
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
import type {
  SerializableToolDefinition,
  TokenUsage,
} from '../../../lib/types.ts';
import {
  createGoogleGenAiThreadManager,
  type GoogleGenAiThreadManagerHooks,
} from './thread-manager.ts';

import type {
  Content,
  FunctionDeclaration,
  GenerateContentConfig,
  GenerateContentResponse,
  GenerateContentResponseUsageMetadata,
  GoogleGenAI,
  Part,
} from '@google/genai';
import { CancelledFailure } from '@temporalio/common';
import { createHash, randomBytes } from 'node:crypto';

const SOURCE = 'gemini' satisfies IntegrationSource;

const isAbortError = (error: unknown): boolean =>
  error instanceof Error && error.name === 'AbortError';

/**
 * Our own deadline first — `httpOptions.timeout` fired — then the provider's
 * own signals. `undefined` means a defect, which keeps flying with its stack.
 */
function googleGenAiFailure(error: unknown): Failure | undefined {
  if (isAbortError(error)) {
    return new LlmRequestTimeout(SOURCE, {
      cause: error instanceof Error ? error : undefined,
    });
  }
  return classifyLlmThrow(error, { source: SOURCE });
}

/** Cancellation is a decision made elsewhere, so it is never a call outcome. */
function throwIfCancelled(error: unknown, signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw new CancelledFailure(
    'Google GenAI stream aborted',
    undefined,
    error instanceof Error ? error : undefined,
  );
}

/**
 * The token count and the cache write. Classified but not counted: the
 * denominator is one per model invocation.
 */
function mapAuxiliaryThrow(error: unknown, signal?: AbortSignal): never {
  throwIfCancelled(error, signal);
  const failure = googleGenAiFailure(error);
  if (failure) throw toApplicationFailure(failure);
  throw error;
}

/** The model invocation itself, which is what the counter measures. */
function mapInvocationThrow(
  error: unknown,
  finishCall: ReturnType<typeof startModelCall>,
  signal?: AbortSignal,
): never {
  if (signal?.aborted) finishCall('cancelled');
  throwIfCancelled(error, signal);
  const failure = googleGenAiFailure(error);
  finishCall(failure?.kind ?? 'defect');
  if (failure) throw toApplicationFailure(failure);
  throw error;
}

/**
 * `caches.create` refusals the caller already knows how to answer: send the
 * prefix inline. `countTokens` and the cache endpoint disagree by enough that
 * a prefix counted over the floor still comes back under it, and inline bytes
 * `countTokens` accepts can still exceed the cache's data-size limit. Either
 * way the same create fails again, so the prefix stays inline for this TTL.
 * A 400 on any other argument is not one of these and still throws.
 */
const GEMINI_CACHE_BELOW_FLOOR =
  'minimum token count to start explicit caching';
const GEMINI_CACHE_TOO_LARGE = 'exceeds the data size limit';

function isUncacheableGeminiPrefix(error: unknown) {
  if (!(error instanceof Error)) return false;
  if ((error as { status?: unknown }).status !== 400) return false;
  return (
    error.message.includes(GEMINI_CACHE_BELOW_FLOOR) ||
    error.message.includes(GEMINI_CACHE_TOO_LARGE)
  );
}

export interface GoogleGenAiModelInvokerConfig {
  redis: Redis;
  client: GoogleGenAI;
  model: string;
  hooks?: GoogleGenAiThreadManagerHooks;
  /**
   * Redis TTL for the thread's keys; defaults to 90 days. Use a shorter
   * value (hours) with a cold tier. Distinct from `cache.ttlSeconds`
   * (server-side context caching).
   */
  ttlSeconds?: number;
  /** Passed through to `generateContentStream().config`.
   *  `systemInstruction`, `tools`, and `abortSignal` are managed by the
   *  invoker and will override any values set here. */
  config?: GenerateContentConfig;
  /**
   * Caches the thread's first `splitIndex` messages server-side (with
   * `systemInstruction`, `tools`, and `toolConfig`), sending only the
   * messages after them on each call.
   */
  cache?: {
    /**
     * How many leading messages the cached prefix holds. Nothing is cached
     * while `contents.length <= splitIndex`, or while those messages are
     * worth less than `minTokens`.
     */
    splitIndex: number;
    /** Prefixes below this are left inline: Gemini rejects an explicit cache
     *  whose content is under a per-model floor. Default: 4096. */
    minTokens?: number;
    /** Default: 300. */
    ttlSeconds?: number;
  };
  /**
   * Rewrites prepared contents just before they reach Gemini, one output
   * message per input message. It is called only with the messages being
   * sent, so a prefix already in the cache is not resolved again. The thread
   * keeps what it stored, so a message can hold a stable reference that is
   * turned into bytes or a short-lived URL only for the call.
   *
   * Cache fingerprints are taken over the stored contents, not the resolved
   * ones, so a reference that resolves differently on every call still reuses
   * its cached prefix.
   */
  resolveContents?: (
    contents: Content[],
    ctx: { signal?: AbortSignal },
  ) => Promise<Content[]>;
  /**
   * The caller's verdict on a response that arrived, given its last chunk
   * (which carries the usage). A returned failure is thrown in place of the
   * answer, so an answer the caller can tell is unusable never reaches the
   * thread.
   */
  checkResponse?: (response: GenerateContentResponse) => Failure | undefined;
}

const DEFAULT_CACHE_TTL_SECONDS = 300;
const DEFAULT_MIN_CACHE_TOKENS = 4096;

/**
 * What Redis holds for a thread's cached prefix. `name` is absent when the
 * prefix at `length` was left inline — measured below `minTokens`, or
 * `caches.create` refused it — which is what keeps the next turns from
 * repeating that measurement or that refusal.
 *
 * `fingerprint` covers everything Gemini freezes on the cache (prefix
 * messages, system instruction, tools, toolConfig). Length alone is not
 * enough: a rewind can replace the prefix while keeping the same count, and
 * enabled tools can change between turns.
 */
interface CachedPrefix {
  name?: string;
  length: number;
  fingerprint: string;
}

export function geminiCachedPrefixFingerprint(frozen: {
  contents: Content[];
  systemInstruction?: GenerateContentConfig['systemInstruction'];
  tools?: GenerateContentConfig['tools'];
  toolConfig?: GenerateContentConfig['toolConfig'];
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        contents: frozen.contents,
        systemInstruction: frozen.systemInstruction ?? null,
        tools: frozen.tools ?? null,
        toolConfig: frozen.toolConfig ?? null,
      }),
    )
    .digest('hex');
}

function parseCachedPrefix(raw: string | null): CachedPrefix | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as CachedPrefix).length === 'number' &&
      typeof (parsed as CachedPrefix).fingerprint === 'string'
    ) {
      return parsed as CachedPrefix;
    }
  } catch {
    // A value written by an earlier key format; treat it as absent and
    // overwrite it below.
  }
  return undefined;
}

function answersFunctionCall(content: Content | undefined): boolean {
  return !!content?.parts?.some((part) => part.functionResponse);
}

function toFunctionDeclarations(
  tools: SerializableToolDefinition[],
): FunctionDeclaration[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    parametersJsonSchema: t.schema,
  }));
}

function answerSchemaInstruction(schema: Record<string, unknown>): string {
  return `When you give your final answer, reply with only a JSON value that matches this JSON Schema:\n${JSON.stringify(schema)}`;
}

/**
 * The response is saved to the thread before the activity returns.
 *
 * @example
 * ```typescript
 * import { createGoogleGenAiModelInvoker } from 'zeitlich/adapters/thread/google-genai';
 * import { createRunAgentActivity } from 'zeitlich';
 * import { GoogleGenAI } from '@google/genai';
 *
 * const client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
 * const invoker = createGoogleGenAiModelInvoker({
 *   redis,
 *   client,
 *   model: 'gemini-2.5-flash',
 * });
 *
 * return { ...createRunAgentActivity(client, invoker, "myAgent") };
 * ```
 */
export function createGoogleGenAiModelInvoker({
  redis,
  client,
  model,
  hooks,
  ttlSeconds,
  config: generationConfig,
  cache: cacheConfig,
  resolveContents,
  checkResponse,
}: GoogleGenAiModelInvokerConfig) {
  return async function invokeModel(
    config: ModelInvokerConfig,
  ): Promise<AgentResponse<Content>> {
    const { threadId, threadKey, state, assistantMessageId } = config;
    const { heartbeat, signal } = getActivityContext();

    const thread = createGoogleGenAiThreadManager({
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
    const { contents, systemInstruction: threadInstruction } =
      await thread.prepareForInvocation();
    const functionDeclarations = toFunctionDeclarations(state.tools);
    const tools =
      functionDeclarations.length > 0 ? [{ functionDeclarations }] : undefined;
    // Gemini constrains the answer to a schema only when no function is
    // declared; with tools the schema can only be asked for.
    const systemInstruction =
      state.outputFormat && tools
        ? [
            ...(threadInstruction ?? []),
            { text: answerSchemaInstruction(state.outputFormat) },
          ]
        : threadInstruction;
    // Resolved only for what is sent, so a cached prefix is not fetched again.
    const resolve = async (messages: Content[]): Promise<Content[]> => {
      if (!resolveContents || messages.length === 0) return messages;
      const out = await resolveContents(messages, { signal });
      if (out.length !== messages.length) {
        throw new Error(
          `resolveContents returned ${out.length} messages for ${messages.length}`,
        );
      }
      return out;
    };
    // The resolved form of `contents[0, resolvedHead.length)`, when the
    // prefix was resolved to measure or create a cache.
    let resolvedHead: Content[] = [];

    const {
      systemInstruction: _si,
      tools: _t,
      abortSignal: _as,
      cachedContent: callerCachedContent,
      toolConfig: callerToolConfig,
      ...callerConfig
    } = generationConfig ?? {};

    let liveStart = 0;
    let cachedContentName: string | undefined;
    let cachedWriteTokens: number | undefined;
    // A cache created below is billed whatever happens to the call, and once
    // the call answers so is the rest. Recorded on each failure after that
    // point, so a retry that never succeeds still loses nothing it could report.
    const provider = client.vertexai ? 'vertex' : 'gemini';
    let servedModel = `${provider}:${model}`;
    let usage: TokenUsage = {};
    const recordBilled = () => {
      if (Object.keys(usage).length > 0) recordBilledUsage(servedModel, usage);
    };

    if (cacheConfig) {
      const ttl = cacheConfig.ttlSeconds ?? DEFAULT_CACHE_TTL_SECONDS;
      // Expire the pointer just before the cache itself, so a turn never
      // sends a `cachedContent` name that Gemini has already dropped.
      const redisTtl = ttl - 5;
      const minTokens = cacheConfig.minTokens ?? DEFAULT_MIN_CACHE_TOKENS;
      const cacheRedisKey = `${threadKey ?? 'messages'}:gemini-cache:${model}:thread:${threadId}`;
      const cacheContentConfig = {
        ...(systemInstruction ? { systemInstruction } : {}),
        ...(tools ? { tools } : {}),
      };
      const frozenExtras = {
        ...cacheContentConfig,
        ...(callerToolConfig ? { toolConfig: callerToolConfig } : {}),
      };

      const stored = parseCachedPrefix(await redis.get(cacheRedisKey));
      // `truncateFromId` above can leave the thread shorter than what was
      // cached on a previous attempt, and a prefix longer than the thread is
      // no longer a prefix of it. A matching length is still stale when the
      // frozen messages, system instruction, tools, or toolConfig changed.
      let prefix =
        stored &&
        stored.length <= contents.length &&
        stored.fingerprint ===
          geminiCachedPrefixFingerprint({
            contents: contents.slice(0, stored.length),
            ...frozenExtras,
          })
          ? stored
          : undefined;

      // The prefix is skipped outright until the thread is longer than it,
      // which is what keeps a message live.
      let target =
        contents.length > cacheConfig.splitIndex ? cacheConfig.splitIndex : 0;
      // Gemini 3.8 rejects a cache whose last message answers a function
      // call ("Requests ending with a model turn are not supported"), so such
      // a message stays live and the prefix ends on the call before it.
      while (target > 0 && answersFunctionCall(contents[target - 1])) {
        target--;
      }

      // The prefix has nowhere to grow, so it is measured once and then only
      // revisited if its cache (or the below-floor verdict) expired.
      if (target > (prefix?.length ?? 0)) {
        const candidate = contents.slice(0, target);
        resolvedHead = await resolve(candidate);

        // Measured rather than estimated: Gemini rejects a create below its
        // floor outright, and early turns of an image or video thread sit
        // just under it. Only Vertex counts `systemInstruction`/`tools` —
        // the Developer API rejects them outright, so there the count runs
        // low and we cache a little later than we could. The cache endpoint
        // can still refuse a prefix this count accepted; that refusal is
        // handled on the create below.
        let totalTokens: number | undefined;
        try {
          ({ totalTokens } = await client.models.countTokens({
            model,
            contents: resolvedHead,
            config: {
              ...(client.vertexai ? cacheContentConfig : {}),
              abortSignal: signal,
            },
          }));
        } catch (error) {
          throw mapAuxiliaryThrow(error, signal);
        }

        const fingerprint = geminiCachedPrefixFingerprint({
          contents: candidate,
          ...frozenExtras,
        });
        if ((totalTokens ?? 0) < minTokens) {
          prefix = { length: target, fingerprint };
        } else {
          let refused = false;
          let cacheInstance:
            | Awaited<ReturnType<GoogleGenAI['caches']['create']>>
            | undefined;
          try {
            cacheInstance = await client.caches.create({
              model,
              config: {
                contents: resolvedHead,
                ...cacheContentConfig,
                ...(callerToolConfig ? { toolConfig: callerToolConfig } : {}),
                ttl: `${ttl}s`,
                abortSignal: signal,
              },
            });
          } catch (error) {
            if (!isUncacheableGeminiPrefix(error)) {
              throw mapAuxiliaryThrow(error, signal);
            }
            refused = true;
          }
          if (refused) {
            prefix = { length: target, fingerprint };
          } else {
            if (!cacheInstance?.name) {
              throw new Error(
                'Gemini cache creation did not return a cache name',
              );
            }
            prefix = {
              name: cacheInstance.name,
              length: target,
              fingerprint,
            };
            cachedWriteTokens =
              cacheInstance.usageMetadata?.totalTokenCount ?? undefined;
            if (cachedWriteTokens !== undefined) {
              usage = { cachedWriteTokens };
            }
          }
        }

        // The superseded cache is left to expire on its own TTL rather than
        // deleted, so a turn is never blocked on cleanup.
        if (redisTtl > 0) {
          try {
            await redis.set(cacheRedisKey, JSON.stringify(prefix), {
              EX: redisTtl,
            });
          } catch (error) {
            recordBilled();
            throw error;
          }
        }
      }

      if (prefix?.name) {
        cachedContentName = prefix.name;
        liveStart = prefix.length;
      }
    }

    let liveContents: Content[];
    try {
      liveContents =
        liveStart === 0 && resolvedHead.length > 0
          ? [
              ...resolvedHead,
              ...(await resolve(contents.slice(resolvedHead.length))),
            ]
          : await resolve(contents.slice(liveStart));
    } catch (error) {
      recordBilled();
      throw error;
    }

    let stream: Awaited<
      ReturnType<GoogleGenAI['models']['generateContentStream']>
    >;
    const finishCall = startModelCall(SOURCE, config, servedModel);
    try {
      stream = await client.models.generateContentStream({
        model,
        contents: liveContents,
        config: {
          ...callerConfig,
          ...(state.outputFormat &&
            !tools && {
              responseMimeType: 'application/json',
              responseJsonSchema: state.outputFormat,
            }),
          ...(cachedContentName
            ? { cachedContent: cachedContentName }
            : {
                ...(callerCachedContent
                  ? { cachedContent: callerCachedContent }
                  : {
                      ...(systemInstruction ? { systemInstruction } : {}),
                      ...(tools ? { tools } : {}),
                    }),
                ...(callerToolConfig ? { toolConfig: callerToolConfig } : {}),
              }),
          abortSignal: signal,
        },
      });
    } catch (error) {
      recordBilled();
      throw mapInvocationThrow(error, finishCall, signal);
    }

    const allParts: Part[] = [];
    let lastChunk: GenerateContentResponse | undefined;
    try {
      for await (const chunk of stream) {
        lastChunk = chunk;
        allParts.push(...(chunk.candidates?.[0]?.content?.parts ?? []));
        heartbeat?.();
      }
    } catch (error) {
      recordBilled();
      throw mapInvocationThrow(error, finishCall, signal);
    }

    if (!lastChunk) {
      const empty = new LlmEmptyResponse(SOURCE);
      finishCall(empty.kind, usage);
      recordBilled();
      throw toApplicationFailure(empty);
    }

    if (lastChunk.modelVersion) {
      servedModel = `${provider}:${lastChunk.modelVersion}`;
    }
    usage = toGeminiUsage(lastChunk.usageMetadata, cachedWriteTokens);

    // A block arrives on a successful stream, so no catch can see it. A
    // truncation is left to the caller: the turn's complete tool calls are in
    // `allParts` for the session to act on.
    const withheld = classifyGeminiResponse(lastChunk, { source: SOURCE });
    finishCall(withheld?.kind ?? 'ok', usage, servedModel);
    if (withheld) {
      recordBilled();
      throw toApplicationFailure(withheld);
    }

    const rejected = checkResponse?.(lastChunk);
    if (rejected) {
      recordBilled();
      throw toApplicationFailure(rejected);
    }

    for (const part of allParts) {
      if (part.functionCall && !part.functionCall.id) {
        part.functionCall.id = randomBytes(8).toString('hex');
      }
    }

    const modelContent: Content = { role: 'model', parts: allParts };

    const createdAt = new Date().toISOString();
    try {
      await thread.appendModelContent(assistantMessageId, allParts, {
        usage,
        model: servedModel,
        createdAt,
      });
    } catch (error) {
      // The retry calls the model again, so this answer is billed for nothing.
      recordBilled();
      throw error;
    }

    return {
      resultAppended: true,
      createdAt,
      message: modelContent,
      text: allParts
        .filter((part) => typeof part.text === 'string' && !part.thought)
        .map((part) => part.text)
        .join(''),
      rawToolCalls: allParts
        .filter(
          (
            p,
          ): p is Part & { functionCall: NonNullable<Part['functionCall']> } =>
            !!p.functionCall,
        )
        .map((p) => ({
          id: p.functionCall.id,
          name: p.functionCall.name ?? '',
          args: p.functionCall.args ?? {},
        })),
      usage,
      model: servedModel,
    };
  };
}

/**
 * Gemini counts the cached prompt inside `promptTokenCount` and tool results
 * outside it, and leaves thoughts out of `candidatesTokenCount` though they
 * are billed as output. Rearranged here to the normalized meanings.
 * `cachedWriteTokens` is the explicit cache this call created, if it did;
 * that call then reads it too, so it shows in `cachedReadTokens` as well,
 * and `promptTokens` carries the prompt's length without the overlap.
 */
function toGeminiUsage(
  usageMetadata: GenerateContentResponseUsageMetadata | undefined,
  cachedWriteTokens: number | undefined,
) {
  const prompt = usageMetadata?.promptTokenCount;
  const toolUsePrompt = usageMetadata?.toolUsePromptTokenCount;
  const cached = usageMetadata?.cachedContentTokenCount;
  const candidates = usageMetadata?.candidatesTokenCount;
  const thoughts = usageMetadata?.thoughtsTokenCount;
  return {
    ...((prompt !== undefined || toolUsePrompt !== undefined) && {
      inputTokens: (prompt ?? 0) - (cached ?? 0) + (toolUsePrompt ?? 0),
      promptTokens: (prompt ?? 0) + (toolUsePrompt ?? 0),
    }),
    ...((candidates !== undefined || thoughts !== undefined) && {
      outputTokens: (candidates ?? 0) + (thoughts ?? 0),
    }),
    ...(cachedWriteTokens !== undefined && { cachedWriteTokens }),
    ...(cached !== undefined && { cachedReadTokens: cached }),
    ...(thoughts !== undefined && { reasonTokens: thoughts }),
  };
}

export async function invokeGoogleGenAiModel({
  redis,
  client,
  model,
  hooks,
  ttlSeconds,
  config,
  generationConfig,
  cache,
  resolveContents,
  checkResponse,
}: {
  redis: Redis;
  client: GoogleGenAI;
  model: string;
  hooks?: GoogleGenAiThreadManagerHooks;
  ttlSeconds?: number;
  config: ModelInvokerConfig;
  generationConfig?: GenerateContentConfig;
  cache?: GoogleGenAiModelInvokerConfig['cache'];
  resolveContents?: GoogleGenAiModelInvokerConfig['resolveContents'];
  checkResponse?: GoogleGenAiModelInvokerConfig['checkResponse'];
}): Promise<AgentResponse<Content>> {
  const invoker = createGoogleGenAiModelInvoker({
    redis,
    client,
    model,
    hooks,
    ...(ttlSeconds !== undefined && { ttlSeconds }),
    config: generationConfig,
    cache,
    resolveContents,
    checkResponse,
  });
  return invoker(config);
}
