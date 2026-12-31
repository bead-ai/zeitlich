/**
 * @module Failure variants of the `llm` domain: model invocation, any provider.
 *
 * Two groups. The provider states the first — a throw it raised, or a 200 it
 * withheld — and the service raises them. The caller states the second: the
 * answer arrived and cannot be used. Both live here because the zeitlich
 * adapters raise them too, and zeitlich can reach no package but this one.
 */

import type { Obj } from '../obj.ts';
import { isObj, readString } from '../obj.ts';
import {
  type ClassifiedThrow,
  causeChain,
  classifyThrow,
  errorBodyMessage,
  errorBodyType,
  httpStatus,
  ProviderUnavailable,
  providerCode,
  retryAfterMs,
} from './classify.ts';
import {
  BusinessFailure,
  type BusinessFailureOptions,
  OperationalFailure,
  type OperationalFailureOptions,
} from './failure.ts';

export interface LlmContext {
  /** Stable, low-cardinality provider identifier, for example `gemini`. */
  readonly source: string;
}

/**
 * The provider is out of quota for us. Distinct from {@link LlmOverloaded}
 * because the wait it implies is ours to shorten — a smaller batch or fewer
 * parallel calls clears it, where an overload only clears with time.
 */
export class LlmRateLimited extends OperationalFailure('llm.rate_limited') {
  constructor(source: string, options: OperationalFailureOptions = {}) {
    super('model provider rate-limited the request', {
      ...options,
      retryHint: 'transient',
      source,
    });
  }
}

/** The provider has no capacity right now. Nothing we send differently helps. */
export class LlmOverloaded extends OperationalFailure('llm.overloaded') {
  constructor(source: string, options: OperationalFailureOptions = {}) {
    super('model provider is overloaded', {
      ...options,
      retryHint: 'transient',
      source,
    });
  }
}

/**
 * The provider gave up on its own deadline — separate from the
 * `provider.unavailable` a bare 504 would otherwise become. The request reached
 * the model and ran too long, so the same prompt tends to expire again and the
 * fix is a smaller one.
 */
export class LlmDeadlineExceeded extends OperationalFailure(
  'llm.deadline_exceeded',
) {
  constructor(source: string, options: OperationalFailureOptions = {}) {
    super('model provider deadline expired', {
      ...options,
      retryHint: 'transient',
      source,
    });
  }
}

/** Our own deadline, not the provider's: the caller aborted the request. */
export class LlmRequestTimeout extends OperationalFailure(
  'llm.request_timeout',
) {
  constructor(source: string, options: OperationalFailureOptions = {}) {
    super('model request timed out', {
      ...options,
      retryHint: 'transient',
      source,
    });
  }
}

/** The call succeeded and carried no content — a provider anomaly, not a refusal. */
export class LlmEmptyResponse extends OperationalFailure('llm.empty_response') {
  constructor(source: string, options: OperationalFailureOptions = {}) {
    super('model returned no content', {
      ...options,
      retryHint: 'transient',
      source,
    });
  }
}

/**
 * The model refused, or its safety filters stopped the response. Operational,
 * not business: a refusal is not deterministic, so the next attempt on the same
 * prompt often answers. Two activities already depend on that re-roll.
 */
export class LlmBlocked extends OperationalFailure('llm.blocked') {
  constructor(
    source: string,
    /** The provider's own finish or block reason, a closed low-cardinality set. */
    reason: string,
    options: OperationalFailureOptions = {},
  ) {
    super(`model blocked the response: ${reason}`, {
      ...options,
      retryHint: 'transient',
      source,
    });
  }
}

/**
 * The prompt did not fit the model's context window or its request byte cap.
 * Only less material clears it.
 */
export class LlmContextExceeded extends BusinessFailure(
  'llm.context_exceeded',
) {
  override readonly userMessage =
    'There was too much material for the model to consider at once.';

  constructor(source: string, options: BusinessFailureOptions = {}) {
    super('input exceeded the model context window', { ...options, source });
  }
}

/**
 * undici's `response.json()` threw while decoding a body past V8's string cap.
 * The same prompt tends to return another body that cannot be read, so a
 * retry does not clear it.
 */
export class LlmResponseTooLarge extends BusinessFailure(
  'llm.response_too_large',
) {
  override readonly userMessage = 'The model response was too large to read.';

  constructor(source: string, options: BusinessFailureOptions = {}) {
    super('model response exceeded the runtime string limit', {
      ...options,
      source,
    });
  }
}

/**
 * The caller's verdicts on an answer that arrived. All four are retryable on
 * purpose: the call sits inside the activity, so an attempt re-rolls the model
 * and usually comes back with a usable answer.
 */

/** The turn carried no tool call, so the loop has nothing to apply. */
export class LlmNoToolCall extends OperationalFailure('llm.no_tool_call') {}

/** The tool input did not match the tool's schema. */
export class LlmSchemaInvalid extends OperationalFailure(
  'llm.schema_invalid',
) {}

/** Parsed, but broke a rule no schema expresses — a count or a collision. */
export class LlmSemanticsInvalid extends OperationalFailure(
  'llm.semantics_invalid',
) {}

/**
 * The turn stopped at the token limit with no salvageable tool call. The
 * caller's verdict, never the service's: a truncated message can still carry
 * complete tool calls, and whether those are enough is the caller's to judge.
 */
export class LlmTruncated extends OperationalFailure('llm.truncated') {}

/** What {@link classifyLlmThrow} adds to the generic classifier's outcomes. */
export type LlmProviderThrow =
  LlmDeadlineExceeded | LlmOverloaded | LlmRateLimited | LlmResponseTooLarge;

/** A 200 the provider withheld. None of these is ever a throw. */
export type LlmWithheldResponse =
  LlmBlocked | LlmContextExceeded | LlmSchemaInvalid | LlmTruncated;

const HTTP_RATE_LIMITED = 429;
const HTTP_OVERLOADED = 529;

const BEDROCK_THROTTLING_NAME = 'ThrottlingException';

const RATE_LIMITED_BODY_TYPES = new Set([
  'rate_limit_error',
  'insufficient_quota',
  'rate_limit_exceeded',
]);
const OVERLOADED_BODY_TYPES = new Set(['overloaded_error']);

const OPENAI_CONTEXT_EXCEEDED_CODE = 'context_length_exceeded';

/** Body is the bare sentence; `Error.message` prefixes it with the status. */
const ANTHROPIC_PROMPT_TOO_LONG_MESSAGE =
  /^prompt is too long: \d+ tokens > \d+ maximum$/;

const BEDROCK_INPUT_TOO_LONG_MESSAGE = 'Input is too long.';

/** Anthropic 413 `request_too_large` body. */
const ANTHROPIC_REQUEST_TOO_LARGE_TYPE = 'request_too_large';
const ANTHROPIC_REQUEST_TOO_LARGE_MESSAGE =
  'Request exceeds the maximum allowed size';

function isContextWindowMessage(message: string) {
  return (
    message === BEDROCK_INPUT_TOO_LONG_MESSAGE ||
    ANTHROPIC_PROMPT_TOO_LONG_MESSAGE.test(message)
  );
}

function isContextWindowExceeded(obj: Obj): boolean {
  const status = httpStatus(obj);
  if (status !== undefined && status !== 400) return false;
  const body = errorBodyMessage(obj);
  if (body !== undefined && isContextWindowMessage(body) && status === 400) {
    return true;
  }
  const message = readString(obj, 'message');
  return (
    message?.startsWith('400 ') === true &&
    isContextWindowMessage(message.slice(4))
  );
}

function isRequestTooLarge(obj: Obj): boolean {
  if (httpStatus(obj) !== 413) return false;
  if (anthropicErrorType(obj) !== ANTHROPIC_REQUEST_TOO_LARGE_TYPE)
    return false;
  return errorBodyMessage(obj) === ANTHROPIC_REQUEST_TOO_LARGE_MESSAGE;
}

/**
 * Node throws this exact message from `TextDecoder` once a string would pass
 * `0x1fffffe8`. `parseJSONFromBytes` is undici's `response.json()` path;
 * `Buffer.toString` of a file we loaded does not go through that frame, and
 * stays a defect.
 */
const V8_STRING_CAP_MESSAGE =
  'Cannot create a string longer than 0x1fffffe8 characters';

/**
 * `@google/genai` is a `fetch` client, not gRPC: it stringifies the whole error
 * body into the message, so Google's canonical status arrives as text rather
 * than a numeric code. Matched rather than parsed because the body shows up
 * three ways: bare, prefixed `got status: <STATUS>. `, and — when the response
 * was not `application/json` — nested as a string, so the quotes are escaped.
 */
const GOOGLE_STATUS_PATTERN = /\\?"status\\?"\s*:\s*\\?"([A-Z_]+)\\?"/;

function googleStatus(obj: Obj): string | undefined {
  const message = readString(obj, 'message');
  return message?.match(GOOGLE_STATUS_PATTERN)?.[1];
}

/** The `type` an Anthropic `APIError` carries on the object as well as in the body. */
function anthropicErrorType(obj: Obj): string | undefined {
  return errorBodyType(obj) ?? readString(obj, 'type');
}

function isRateLimited(obj: Obj): boolean {
  const type = anthropicErrorType(obj);
  if (type !== undefined && RATE_LIMITED_BODY_TYPES.has(type)) return true;
  if (googleStatus(obj) === 'RESOURCE_EXHAUSTED') return true;
  // A Bedrock throttle that arrived mid-stream: the SDK flattened it, so the
  // exception name in the body is all that is left of a 429.
  if (errorBodyMessage(obj) === BEDROCK_THROTTLING_NAME) return true;
  return httpStatus(obj) === HTTP_RATE_LIMITED;
}

function isOverloaded(obj: Obj): boolean {
  const type = anthropicErrorType(obj);
  if (type !== undefined && OVERLOADED_BODY_TYPES.has(type)) return true;
  return httpStatus(obj) === HTTP_OVERLOADED;
}

function isDeadlineExceeded(obj: Obj): boolean {
  return googleStatus(obj) === 'DEADLINE_EXCEEDED';
}

function isGoogleInternal(obj: Obj): boolean {
  return googleStatus(obj) === 'INTERNAL';
}

function isUndiciJsonStringCap(obj: Obj): boolean {
  if (readString(obj, 'message') !== V8_STRING_CAP_MESSAGE) return false;
  const stack = readString(obj, 'stack');
  return stack?.includes('parseJSONFromBytes') === true;
}

/** The code sits on the error object and in the body, depending on the SDK path. */
function isOpenAiContextExceeded(obj: Obj): boolean {
  if (readString(obj, 'code') === OPENAI_CONTEXT_EXCEEDED_CODE) return true;
  const body = obj.error;
  if (!isObj(body)) return false;
  const nested = body.error;
  return (
    (isObj(nested) ? readString(nested, 'code') : undefined) ===
      OPENAI_CONTEXT_EXCEEDED_CODE ||
    readString(body, 'code') === OPENAI_CONTEXT_EXCEEDED_CODE
  );
}

/**
 * The three conditions a generic classifier collapses: a rate limit and an
 * overload are both `provider.throttled` to it, and a provider deadline is a
 * bare 504. `undefined` means "not mine", so it sits ahead of the generic
 * detectors rather than replacing them — the inverse of the usual order, and
 * the only reason to run a provider detector first.
 *
 * A 400, a 401 or a 404 from a model provider is our request or our
 * credentials, so none of them is read here and each stays a defect.
 */
export function llmProviderThrow(
  err: unknown,
  source: string,
): LlmProviderThrow | ProviderUnavailable | undefined {
  const cause = err instanceof Error ? err : undefined;
  for (const obj of causeChain(err)) {
    const options = {
      retryAfterMs: retryAfterMs(obj),
      providerCode: providerCode(obj),
      cause,
    } as const;
    if (isUndiciJsonStringCap(obj))
      return new LlmResponseTooLarge(source, { cause });
    if (isRateLimited(obj)) return new LlmRateLimited(source, options);
    if (isOverloaded(obj)) return new LlmOverloaded(source, options);
    if (isDeadlineExceeded(obj))
      return new LlmDeadlineExceeded(source, options);
    if (isGoogleInternal(obj)) {
      return new ProviderUnavailable(source, {
        ...options,
        retryHint: 'transient',
      });
    }
  }
  return undefined;
}

/**
 * The same chain for a caller with no service to hang detectors on — the
 * thread adapters, which cannot reach one.
 *
 * A context-window 400, and a 413 whose body is exactly `request_too_large`
 * with "Request exceeds the maximum allowed size", are
 * {@link LlmContextExceeded}: the same payload does not fit on a retry, so
 * it is business and not an {@link llmProviderThrow}.
 */
export function classifyLlmThrow(
  err: unknown,
  context: LlmContext,
): ClassifiedThrow | LlmContextExceeded | LlmProviderThrow | undefined {
  const cause = err instanceof Error ? err : undefined;
  for (const obj of causeChain(err)) {
    if (isContextWindowExceeded(obj) || isRequestTooLarge(obj)) {
      return new LlmContextExceeded(context.source, { cause });
    }
  }
  return llmProviderThrow(err, context.source) ?? classifyThrow(err, context);
}

/**
 * {@link classifyLlmThrow} plus OpenAI's `context_length_exceeded`, which
 * arrives as a 400 rather than a withheld 200. It is business, not
 * operational, so it is not folded into {@link llmProviderThrow}.
 */
export function classifyOpenAiThrow(
  err: unknown,
  context: LlmContext,
): ClassifiedThrow | LlmContextExceeded | LlmProviderThrow | undefined {
  const cause = err instanceof Error ? err : undefined;
  for (const obj of causeChain(err)) {
    if (isOpenAiContextExceeded(obj)) {
      return new LlmContextExceeded(context.source, { cause });
    }
  }
  return classifyLlmThrow(err, context);
}

const GOOGLE_BLOCKED_FINISH_REASONS = new Set([
  'BLOCKLIST',
  'IMAGE_SAFETY',
  'PROHIBITED_CONTENT',
  'RECITATION',
  'SAFETY',
  'SPII',
]);

const GOOGLE_TRUNCATED_FINISH_REASON = 'MAX_TOKENS';

function firstCandidate(response: unknown): Obj | undefined {
  if (!isObj(response)) return undefined;
  const candidates = response.candidates;
  if (!Array.isArray(candidates)) return undefined;
  const first: unknown = candidates[0];
  return isObj(first) ? first : undefined;
}

function promptBlockReason(response: unknown): string | undefined {
  if (!isObj(response)) return undefined;
  const feedback = response.promptFeedback;
  return isObj(feedback) ? readString(feedback, 'blockReason') : undefined;
}

/** Tokenizer sentinel. The SDK `text` getter returns it as the whole body. */
const GEMINI_BOS_SENTINEL = '<bos>';

/**
 * A complete Google response that carried nothing. Not for a stream chunk:
 * every chunk after the content-bearing ones has empty parts, so a streaming
 * caller decides emptiness from the chunks it accumulated.
 */
export function isGeminiResponseEmpty(response: unknown): boolean {
  const candidate = firstCandidate(response);
  if (!candidate) return true;
  const content = candidate.content;
  if (!isObj(content)) return true;
  const parts = content.parts;
  if (!Array.isArray(parts) || parts.length === 0) return true;
  if (parts.some(partCarriesPayload)) return false;
  return joinedAnswerText(parts) === GEMINI_BOS_SENTINEL;
}

/** A tool call or inline bytes is content even when the text part is a sentinel. */
function partCarriesPayload(part: unknown) {
  if (!isObj(part)) return false;
  return (
    part.functionCall !== undefined ||
    part.functionResponse !== undefined ||
    part.inlineData !== undefined
  );
}

/** Non-thought text only, matching the SDK `text` getter. */
function joinedAnswerText(parts: readonly unknown[]) {
  let text = '';
  let sawText = false;
  for (const part of parts) {
    if (!isObj(part) || part.thought === true) continue;
    if (typeof part.text !== 'string') continue;
    sawText = true;
    text += part.text;
  }
  return sawText ? text : undefined;
}

/**
 * A withheld Google response. Neither outcome throws: the call returns 200 and
 * simply carries no usable text, which is why no classifier of throws can see
 * them.
 */
export function classifyGeminiResponse(
  response: unknown,
  context: LlmContext,
): LlmBlocked | LlmTruncated | undefined {
  const blockReason = promptBlockReason(response);
  if (blockReason !== undefined)
    return new LlmBlocked(context.source, blockReason);

  const finishReason = readString(
    firstCandidate(response) ?? {},
    'finishReason',
  );
  if (finishReason === undefined) return undefined;
  if (GOOGLE_BLOCKED_FINISH_REASONS.has(finishReason))
    return new LlmBlocked(context.source, finishReason);
  if (finishReason === GOOGLE_TRUNCATED_FINISH_REASON)
    return new LlmTruncated('model response hit the output token limit', {
      retryHint: 'transient',
    });
  return undefined;
}

const ANTHROPIC_REFUSAL_STOP_REASON = 'refusal';
const ANTHROPIC_TRUNCATED_STOP_REASON = 'max_tokens';
const ANTHROPIC_SCHEMA_STOP_REASON = 'schema_enforcement_failed';
const ANTHROPIC_CONTEXT_STOP_REASON = 'model_context_window_exceeded';

/** The same outcomes on an Anthropic message, which reports them as a stop reason. */
export function classifyAnthropicResponse(
  message: unknown,
  context: LlmContext,
): LlmWithheldResponse | undefined {
  if (!isObj(message)) return undefined;
  const stopReason = readString(message, 'stop_reason');
  if (stopReason === ANTHROPIC_REFUSAL_STOP_REASON)
    return new LlmBlocked(context.source, stopReason);
  if (stopReason === ANTHROPIC_TRUNCATED_STOP_REASON)
    return new LlmTruncated('model response hit the output token limit', {
      retryHint: 'transient',
    });
  if (stopReason === ANTHROPIC_SCHEMA_STOP_REASON)
    return new LlmSchemaInvalid('model response did not match the schema', {
      retryHint: 'transient',
    });
  // Distinct from a truncation: the input did not fit, so a larger
  // `max_tokens` cannot help — only less material can.
  if (stopReason === ANTHROPIC_CONTEXT_STOP_REASON)
    return new LlmContextExceeded(context.source);
  return undefined;
}

/**
 * The withheld outcomes that leave a caller nothing to work with. A truncation
 * is excluded on purpose: its message can still carry complete tool calls, so
 * whether it is recoverable is the caller's to decide, and a service that
 * raised it would make that decision for everyone.
 */
export function unusableAnthropicResponse(
  message: unknown,
  context: LlmContext,
): Exclude<LlmWithheldResponse, LlmTruncated> | undefined {
  const withheld = classifyAnthropicResponse(message, context);
  return withheld instanceof LlmTruncated ? undefined : withheld;
}

const OPENAI_INCOMPLETE_STATUS = 'incomplete';
const OPENAI_TRUNCATED_REASON = 'max_output_tokens';
const OPENAI_FILTERED_REASON = 'content_filter';

/**
 * A refusal is an output content part rather than a status, so it is reached
 * through the response's `output` items instead of read off the top level.
 */
function openAiRefusal(response: Obj): string | undefined {
  const output = response.output;
  if (!Array.isArray(output)) return undefined;
  for (const item of output) {
    if (!isObj(item)) continue;
    const content = item.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (isObj(part) && part.type === 'refusal') {
        return readString(part, 'refusal') ?? 'refusal';
      }
    }
  }
  return undefined;
}

/**
 * Withheld outcomes on an OpenAI Responses object: a stop is
 * `status` plus `incomplete_details.reason`; a refusal is a content part.
 */
export function classifyOpenAiResponse(
  response: unknown,
  context: LlmContext,
): LlmBlocked | LlmTruncated | undefined {
  if (!isObj(response)) return undefined;

  if (readString(response, 'status') === OPENAI_INCOMPLETE_STATUS) {
    const details = response.incomplete_details;
    const reason = isObj(details) ? readString(details, 'reason') : undefined;
    if (reason === OPENAI_TRUNCATED_REASON)
      return new LlmTruncated('model response hit the output token limit', {
        retryHint: 'transient',
      });
    if (reason === OPENAI_FILTERED_REASON)
      return new LlmBlocked(context.source, reason);
  }

  const refusal = openAiRefusal(response);
  return refusal === undefined
    ? undefined
    : new LlmBlocked(context.source, 'refusal');
}

/**
 * As with Anthropic, a truncation is the caller's to judge: the turn's
 * complete tool calls are still on the response.
 */
export function unusableOpenAiResponse(
  response: unknown,
  context: LlmContext,
): LlmBlocked | undefined {
  const withheld = classifyOpenAiResponse(response, context);
  return withheld instanceof LlmTruncated ? undefined : withheld;
}
