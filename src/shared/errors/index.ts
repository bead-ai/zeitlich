/** @module Public exports for shared error management. */

export { isObj, type Obj, readString } from '../obj.ts';
export { readNonEmptyString, truncateString } from '../string.ts';
export {
  type ClassifiedThrow,
  type ClassifyThrowContext,
  causeChain,
  causeOf,
  classifyThrow,
  httpStatus,
  isTransientNetworkError,
  NetworkTransient,
  ProviderThrottled,
  ProviderTimeout,
  ProviderUnavailable,
  retryAfterMs,
} from './classify.ts';
export {
  isUnknownDefect,
  UNKNOWN_DEFECT_TAG,
  UnknownDefect,
} from './defect.ts';
export {
  encodeFailureEnvelope,
  FAILURE_ENVELOPE_LIMITS,
  FAILURE_ENVELOPE_TYPE,
  type FailureDiagnostics,
  type FailureEnvelopeParseError,
  type FailureEnvelopeV1,
  FailureEnvelopeV1Schema,
  type FailureRetry,
  parseFailureEnvelope,
} from './envelope.ts';
export { readErrorId, stampErrorId } from './error-id.ts';
export {
  BusinessFailure,
  type BusinessFailureConstructor,
  type BusinessFailureDefaultMessageConstructor,
  type BusinessFailureOptions,
  conditionOf,
  type Failure,
  type FailureKind,
  type FailureOptions,
  type FieldIssue,
  isFailure,
  OperationalFailure,
  type OperationalFailureConstructor,
  type OperationalFailureDefaultMessageConstructor,
  type OperationalFailureOptions,
  type PublicDetailValue,
  type RetryHint,
  sourceOf,
  TAG_PATTERN,
} from './failure.ts';
export {
  type HandledFailureContext,
  type HandledFailureSite,
  handledFailure,
} from './handled.ts';
export { legacyDetailOf } from './legacy-detail.ts';
export {
  classifyAnthropicResponse,
  classifyGeminiResponse,
  classifyLlmThrow,
  classifyOpenAiResponse,
  classifyOpenAiThrow,
  isGeminiResponseEmpty,
  LlmBlocked,
  type LlmContext,
  LlmContextExceeded,
  LlmDeadlineExceeded,
  LlmEmptyResponse,
  LlmNoToolCall,
  LlmOverloaded,
  type LlmProviderThrow,
  LlmRateLimited,
  LlmRequestTimeout,
  LlmResponseTooLarge,
  LlmSchemaInvalid,
  LlmSemanticsInvalid,
  LlmTruncated,
  llmProviderThrow,
  unusableAnthropicResponse,
  unusableOpenAiResponse,
} from './llm.ts';
export {
  isForbiddenPublicDetailKey,
  PUBLIC_FAILURE_LIMITS,
  type PublicFailureData,
  PublicFailureDataSchema,
  toPublicFailure,
} from './public.ts';
export {
  RedisLockBusy,
  RedisUnavailable,
  redisUnavailableClient,
  redisUnavailableReply,
} from './redis.ts';
export {
  Err,
  Ok,
  type Outcome,
  type Result,
  ResultError,
  unreachable,
  unwrap,
} from './result.ts';
