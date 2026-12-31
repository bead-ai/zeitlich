/** @module Provider-agnostic classification of operational throws. */

import { isObj, type Obj, readNumber, readString } from '../obj.ts';
import {
  OperationalFailure,
  type OperationalFailureOptions,
} from './failure.ts';

/**
 * Provider-agnostic operational classification. Every detector reads error
 * object properties (names, codes, status fields, messages) and never a provider SDK.
 * Cancellation is not detected here: each boundary checks its own signal first.
 */

/** A boundary that already has the driver's or transport's text may keep it as the message. */
interface BoundaryClassifiedOptions extends OperationalFailureOptions {
  readonly message?: string;
}

export class NetworkTransient extends OperationalFailure('network.transient') {
  constructor(source: string, options: BoundaryClassifiedOptions = {}) {
    super(options.message ?? 'transient network failure', {
      ...options,
      source,
    });
  }
}

export class ProviderThrottled extends OperationalFailure(
  'provider.throttled',
) {
  constructor(source: string, options: OperationalFailureOptions = {}) {
    super('provider throttled the request', { ...options, source });
  }
}

export class ProviderUnavailable extends OperationalFailure(
  'provider.unavailable',
) {
  constructor(source: string, options: OperationalFailureOptions = {}) {
    super('provider temporarily unavailable', { ...options, source });
  }
}

export class ProviderTimeout extends OperationalFailure('provider.timeout') {
  constructor(source: string, options: OperationalFailureOptions = {}) {
    super('provider request timed out', { ...options, source });
  }
}

export interface ClassifyThrowContext {
  /** Stable, low-cardinality service identifier, for example `bedrock` or `s3`. */
  readonly source: string;
}

export type ClassifiedThrow =
  NetworkTransient | ProviderThrottled | ProviderUnavailable | ProviderTimeout;

const MAX_CAUSE_DEPTH = 5;

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ECONNABORTED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
]);

const TRANSIENT_NETWORK_MESSAGE_NEEDLES = [
  'socket hang up',
  'network timeout',
  'client network socket disconnected',
  'other side closed',
  'socket closed',
  'econnreset',
  'epipe',
  'etimedout',
];

const THROTTLING_NAMES = new Set([
  'ThrottlingException',
  'Throttling',
  'ThrottledException',
  'TooManyRequestsException',
  'TooManyRequests',
  'RequestLimitExceeded',
  'RequestThrottled',
  'RequestThrottledException',
  'ProvisionedThroughputExceededException',
  'SlowDown',
  'RateLimitError',
]);

const THROTTLING_BODY_TYPES = new Set(['overloaded_error', 'rate_limit_error']);

const UNAVAILABLE_NAMES = new Set([
  'ServiceUnavailable',
  'ServiceUnavailableException',
  'ServiceUnavailableError',
]);

/**
 * Stream `error.type` values for mid-stream provider 5xx. Distinct from
 * {@link UNAVAILABLE_BODY_MESSAGES}: Bedrock flattens `InternalServerException`
 * into the frame *message*, while Anthropic's iterator puts
 * `internalServerException` or `serviceUnavailableException` on `error.type`
 * with a generic processing message. The PascalCase names above match an
 * exception `name`, which this iterator never sets.
 */
const UNAVAILABLE_BODY_TYPES = new Set([
  'internalServerException',
  'serviceUnavailableException',
]);

const UNAVAILABLE_BODY_MESSAGES = new Set([
  'InternalServerException',
  'ModelStreamErrorException',
  'Internal server error',
]);

const TIMEOUT_NAMES = new Set([
  'RequestTimeout',
  'RequestTimeoutException',
  'DeadlineExceeded',
  'APIConnectionTimeoutError',
]);

/**
 * SSE `error.type` when the iterator stringifies the event and leaves `name`
 * unset, so {@link TIMEOUT_NAMES} does not see it. The message is not matched.
 */
const TIMEOUT_BODY_TYPES = new Set(['timeout_error']);

const HTTP_THROTTLED = new Set([429, 529]);
const HTTP_UNAVAILABLE = new Set([502, 503, 504]);
const HTTP_TIMEOUT = 408;

/**
 * Names that identify nothing. `@anthropic-ai/sdk` never assigns `name` on its
 * `APIError` subclasses, so every throw from it — a 503 included — reports the
 * base `Error`, and a diagnostic that says so sends a reader nowhere.
 */
const GENERIC_ERROR_NAMES = new Set(['Error', 'AggregateError']);

const GRPC_DEADLINE_EXCEEDED = 4;
const GRPC_RESOURCE_EXHAUSTED = 8;
const GRPC_UNAVAILABLE = 14;

/**
 * Every object along the `cause` chain, outermost first, bounded at
 * {@link MAX_CAUSE_DEPTH} so a self-referential chain terminates. The
 * provider-specific classifiers walk with this so they share the bound.
 */
export function* causeChain(err: unknown): Generator<Obj> {
  let current: unknown = err;
  for (let depth = 0; isObj(current) && depth < MAX_CAUSE_DEPTH; depth++) {
    yield current;
    current = current.cause;
  }
}

/** The HTTP status a throw carries, wherever the SDK put it. */
export function httpStatus(error: unknown): number | undefined {
  if (!isObj(error)) return undefined;
  const obj = error;
  const metadata = obj.$metadata;
  const response = obj.response;
  return (
    readNumber(obj, 'status') ??
    readNumber(obj, 'statusCode') ??
    readNumber(obj, 'status_code') ??
    (isObj(metadata) ? readNumber(metadata, 'httpStatusCode') : undefined) ??
    (isObj(response) ? readNumber(response, 'status') : undefined)
  );
}

/** gRPC status codes are numeric and travel with `details` or `metadata` (`@grpc/grpc-js`). */
function grpcCode(obj: Obj): number | undefined {
  const code = readNumber(obj, 'code');
  if (code === undefined) return undefined;
  return 'details' in obj || 'metadata' in obj ? code : undefined;
}

function grpcMessagePrefix(obj: Obj): string | undefined {
  const message = readString(obj, 'message');
  const match = message?.match(/^\d+ ([A-Z_]+):/);
  return match?.[1];
}

/**
 * Anthropic SSE error events are `{ type: 'error', error: { type, message } }`.
 * The property may already be on the throw (an `APIError`, or Object.assign of
 * the event). `Stream.iterator` instead stringifies the event into
 * `Error.message` with no `.error` property.
 */
function errorEventBody(obj: Obj): Obj | undefined {
  if (isObj(obj.error)) return obj.error;
  const message = readString(obj, 'message');
  if (message === undefined || message[0] !== '{') return undefined;
  try {
    const parsed: unknown = JSON.parse(message);
    return isObj(parsed) && parsed.type === 'error' && isObj(parsed.error)
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

/** Anthropic-style bodies: `{ error: { type: 'overloaded_error' } }`, possibly nested once more. */
export function errorBodyType(obj: Obj): string | undefined {
  const body = errorEventBody(obj);
  if (body === undefined) return undefined;
  const nested = body.error;
  return (
    (isObj(nested) ? readString(nested, 'type') : undefined) ??
    readString(body, 'type')
  );
}

/**
 * An AWS event-stream exception that an SDK flattened into an error frame:
 * `@anthropic-ai/bedrock-sdk` turns a mid-stream `ThrottlingException` into
 * `{ error: { type: 'api_error', message: 'ThrottlingException' } }`, so the
 * exception name survives only here — `name`, `status` and `$retryable` are
 * all gone by the time the base SDK rethrows it. Anthropic's own stream
 * iterator uses the same envelope with `message: 'Internal server error'`.
 */
export function errorBodyMessage(obj: Obj): string | undefined {
  const body = errorEventBody(obj);
  if (body === undefined) return undefined;
  const nested = body.error;
  return (
    (isObj(nested) ? readString(nested, 'message') : undefined) ??
    readString(body, 'message')
  );
}

function headerValue(headers: unknown, name: string): string | undefined {
  if (!isObj(headers)) return undefined;
  const getter = headers.get;
  if (typeof getter === 'function') {
    const value: unknown = getter.call(headers, name);
    return typeof value === 'string' ? value : undefined;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name && typeof value === 'string') return value;
  }
  return undefined;
}

export function retryAfterMs(obj: Obj): number | undefined {
  // AWS SDK v3 models this as a field on the exception rather than a header,
  // so a throttle or a 5xx that never touched HTTP still advises a delay.
  const seconds = readNumber(obj, 'retryAfterSeconds');
  if (seconds !== undefined && Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }

  const response = obj.response;
  const raw =
    headerValue(obj.headers, 'retry-after') ??
    (isObj(response)
      ? headerValue(response.headers, 'retry-after')
      : undefined);
  if (raw === undefined) return undefined;
  if (/^\d+$/.test(raw)) return Number(raw) * 1000;
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

export function providerCode(obj: Obj): string | undefined {
  const code = readString(obj, 'code');
  if (code !== undefined) return code;
  const name = readString(obj, 'name');
  if (name !== undefined && !GENERIC_ERROR_NAMES.has(name)) return name;
  const status = httpStatus(obj);
  return status === undefined ? undefined : String(status);
}

/** The throw itself when it is an `Error`: a thrown non-Error has no stack to keep. */
export function causeOf(err: unknown): Error | undefined {
  return err instanceof Error ? err : undefined;
}

/** A dropped or unreachable connection, anywhere in the `cause` chain. */
export function isTransientNetworkError(err: unknown): boolean {
  for (const obj of causeChain(err)) {
    if (isTransientNetwork(obj)) return true;
  }
  return false;
}

function isThrottled(obj: Obj): boolean {
  if (matchesName(obj, THROTTLING_NAMES)) return true;
  const status = httpStatus(obj);
  if (status !== undefined && HTTP_THROTTLED.has(status)) return true;
  const retryable = obj.$retryable;
  if (isObj(retryable) && retryable.throttling === true) return true;
  const bodyType = errorBodyType(obj);
  if (bodyType !== undefined && THROTTLING_BODY_TYPES.has(bodyType))
    return true;
  const bodyMessage = errorBodyMessage(obj);
  if (bodyMessage !== undefined && THROTTLING_NAMES.has(bodyMessage))
    return true;
  return (
    grpcCode(obj) === GRPC_RESOURCE_EXHAUSTED ||
    grpcMessagePrefix(obj) === 'RESOURCE_EXHAUSTED'
  );
}

function isUnavailable(obj: Obj): boolean {
  if (matchesName(obj, UNAVAILABLE_NAMES)) return true;
  const bodyType = errorBodyType(obj);
  if (bodyType !== undefined && UNAVAILABLE_BODY_TYPES.has(bodyType))
    return true;
  const bodyMessage = errorBodyMessage(obj);
  if (bodyMessage !== undefined && UNAVAILABLE_BODY_MESSAGES.has(bodyMessage))
    return true;
  const status = httpStatus(obj);
  if (status !== undefined && HTTP_UNAVAILABLE.has(status)) return true;
  if (isObj(obj.$retryable)) return true;
  return (
    grpcCode(obj) === GRPC_UNAVAILABLE ||
    grpcMessagePrefix(obj) === 'UNAVAILABLE'
  );
}

function isProviderTimeout(obj: Obj): boolean {
  if (matchesName(obj, TIMEOUT_NAMES)) return true;
  const bodyType = errorBodyType(obj);
  if (bodyType !== undefined && TIMEOUT_BODY_TYPES.has(bodyType)) return true;
  return (
    httpStatus(obj) === HTTP_TIMEOUT ||
    grpcCode(obj) === GRPC_DEADLINE_EXCEEDED ||
    grpcMessagePrefix(obj) === 'DEADLINE_EXCEEDED'
  );
}

function isTransientNetwork(obj: Obj): boolean {
  const code = readString(obj, 'code');
  if (code !== undefined && TRANSIENT_NETWORK_CODES.has(code)) return true;
  if (readString(obj, 'name') === 'TimeoutError') return true;
  const message = readString(obj, 'message')?.toLowerCase();
  return (
    message !== undefined &&
    TRANSIENT_NETWORK_MESSAGE_NEEDLES.some((needle) => message.includes(needle))
  );
}

function matchesName(obj: Obj, names: ReadonlySet<string>): boolean {
  const code = readString(obj, 'code');
  if (code !== undefined && names.has(code)) return true;
  const name = readString(obj, 'name');
  return name !== undefined && names.has(name);
}

/**
 * Converts a known operational throw into a failure by inspecting each object
 * along the `cause` chain. `undefined` means the throw is a defect (or a
 * failure only the owning module can recognize) and must keep flying.
 */
export function classifyThrow(
  err: unknown,
  context: ClassifyThrowContext,
): ClassifiedThrow | undefined {
  const cause = causeOf(err);
  for (const obj of causeChain(err)) {
    if (isThrottled(obj)) {
      return new ProviderThrottled(context.source, {
        retryHint: 'transient',
        retryAfterMs: retryAfterMs(obj),
        providerCode: providerCode(obj),
        cause,
      });
    }
    if (isProviderTimeout(obj)) {
      return new ProviderTimeout(context.source, {
        retryHint: 'transient',
        providerCode: providerCode(obj),
        cause,
      });
    }
    if (isUnavailable(obj)) {
      return new ProviderUnavailable(context.source, {
        retryHint: 'transient',
        retryAfterMs: retryAfterMs(obj),
        providerCode: providerCode(obj),
        cause,
      });
    }
    if (isTransientNetwork(obj)) {
      return new NetworkTransient(context.source, {
        retryHint: 'transient',
        providerCode: providerCode(obj),
        cause,
      });
    }
  }
  return undefined;
}
