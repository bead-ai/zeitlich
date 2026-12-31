import { retryAfterMs } from '../classify.ts';
import { classifyThrow, isFailure, isTransientNetworkError } from '../index.ts';

import { describe, expect, it } from 'vitest';

const CONTEXT = { source: 'test-provider' } as const;

function errorWith(message: string, props: Record<string, unknown>): Error {
  return Object.assign(new Error(message), props);
}

interface Case {
  readonly name: string;
  readonly error: unknown;
  readonly tag: string | undefined;
  readonly providerCode?: string;
  readonly retryAfterMs?: number;
}

// Shapes mirror what the SDKs actually throw, captured from production logs
// and the SDK sources. Detection is structural: nothing here imports an SDK.
const CASES: readonly Case[] = [
  {
    name: 'AWS SDK v3 ThrottlingException',
    error: errorWith('Rate exceeded', {
      name: 'ThrottlingException',
      $fault: 'client',
      $metadata: { httpStatusCode: 400, requestId: 'r' },
      $retryable: { throttling: true },
    }),
    tag: 'provider.throttled',
    providerCode: 'ThrottlingException',
  },
  {
    name: 'AWS S3 SlowDown',
    error: errorWith('Please reduce your request rate.', {
      name: 'SlowDown',
      $fault: 'server',
      $metadata: { httpStatusCode: 503 },
      $retryable: { throttling: true },
    }),
    tag: 'provider.throttled',
    providerCode: 'SlowDown',
  },
  {
    name: 'AWS ServiceUnavailableException',
    error: errorWith('Service unavailable', {
      name: 'ServiceUnavailableException',
      $fault: 'server',
      $metadata: { httpStatusCode: 503 },
      $retryable: {},
    }),
    tag: 'provider.unavailable',
    providerCode: 'ServiceUnavailableException',
  },
  {
    name: 'AWS retryable InternalFailure',
    error: errorWith('We encountered an internal error', {
      name: 'InternalFailure',
      $fault: 'server',
      $metadata: { httpStatusCode: 500 },
      $retryable: {},
    }),
    tag: 'provider.unavailable',
  },
  {
    name: 'AWS RequestTimeout',
    error: errorWith('Your socket connection to the server was not read', {
      name: 'RequestTimeout',
      $fault: 'client',
      $metadata: { httpStatusCode: 400 },
      $retryable: {},
    }),
    tag: 'provider.timeout',
    providerCode: 'RequestTimeout',
  },
  {
    name: 'Anthropic 429 RateLimitError with retry-after seconds',
    error: errorWith(
      '429 {"type":"error","error":{"type":"rate_limit_error"}}',
      {
        name: 'RateLimitError',
        status: 429,
        headers: { 'retry-after': '30' },
        error: {
          type: 'error',
          error: { type: 'rate_limit_error', message: 'Rate limited' },
        },
      },
    ),
    tag: 'provider.throttled',
    providerCode: 'RateLimitError',
    retryAfterMs: 30_000,
  },
  {
    name: 'Anthropic 529 overloaded_error',
    error: errorWith(
      '529 {"type":"error","error":{"type":"overloaded_error"}}',
      {
        name: 'InternalServerError',
        status: 529,
        headers: new Map([['retry-after', '5']]),
        error: {
          type: 'error',
          error: { type: 'overloaded_error', message: 'Overloaded' },
        },
      },
    ),
    tag: 'provider.throttled',
    retryAfterMs: 5_000,
  },
  {
    // Captured from Bedrock's global Sonnet 5 profile. `@anthropic-ai/sdk`
    // assigns no `name` on `InternalServerError`, so the status is the only
    // thing left that names the condition.
    name: 'Anthropic 503 whose class left the base Error name',
    error: errorWith('503 Bedrock is unable to process your request.', {
      status: 503,
      error: { message: 'Bedrock is unable to process your request.' },
    }),
    tag: 'provider.unavailable',
    providerCode: '503',
  },
  {
    name: 'Anthropic APIConnectionTimeoutError',
    error: errorWith('Request timed out.', {
      name: 'APIConnectionTimeoutError',
    }),
    tag: 'provider.timeout',
    providerCode: 'APIConnectionTimeoutError',
  },
  {
    name: 'Anthropic mid-stream timeout_error, JSON only in Error.message',
    error: new Error(
      '{"type":"error","error":{"details":null,"type":"timeout_error","message":"Request timeout"},"request_id":"req_synthetic"}',
    ),
    tag: 'provider.timeout',
  },
  {
    name: 'Anthropic APIConnectionError wrapping ECONNRESET',
    error: errorWith('Connection error.', {
      name: 'APIConnectionError',
      cause: errorWith('read ECONNRESET', {
        code: 'ECONNRESET',
        syscall: 'read',
      }),
    }),
    tag: 'network.transient',
    providerCode: 'ECONNRESET',
  },
  {
    name: 'Google GenAI ApiError 429',
    error: errorWith(
      'got status: 429 Too Many Requests. {"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}',
      { name: 'ApiError', status: 429 },
    ),
    tag: 'provider.throttled',
    providerCode: 'ApiError',
  },
  {
    name: 'Google GenAI ApiError 503',
    error: errorWith('got status: 503 Service Unavailable.', {
      name: 'ApiError',
      status: 503,
    }),
    tag: 'provider.unavailable',
  },
  {
    name: 'grpc-js RESOURCE_EXHAUSTED',
    error: errorWith('8 RESOURCE_EXHAUSTED: Quota exceeded', {
      code: 8,
      details: 'Quota exceeded',
      metadata: {},
    }),
    tag: 'provider.throttled',
  },
  {
    name: 'grpc-js DEADLINE_EXCEEDED',
    error: errorWith('4 DEADLINE_EXCEEDED: Deadline exceeded', {
      code: 4,
      details: 'Deadline exceeded',
      metadata: {},
    }),
    tag: 'provider.timeout',
  },
  {
    name: 'grpc-js UNAVAILABLE',
    error: errorWith('14 UNAVAILABLE: No connection established', {
      code: 14,
      details: 'No connection established',
      metadata: {},
    }),
    tag: 'provider.unavailable',
  },
  {
    name: 'undici socket closed by peer',
    error: errorWith('other side closed', {
      name: 'SocketError',
      code: 'UND_ERR_SOCKET',
    }),
    tag: 'network.transient',
    providerCode: 'UND_ERR_SOCKET',
  },
  {
    name: 'fetch failed wrapping a connect timeout',
    error: errorWith('fetch failed', {
      name: 'TypeError',
      cause: errorWith('Connect Timeout Error', {
        code: 'UND_ERR_CONNECT_TIMEOUT',
      }),
    }),
    tag: 'network.transient',
  },
  {
    name: 'socket hang up',
    error: new Error('socket hang up'),
    tag: 'network.transient',
  },
  {
    name: 'Node client TimeoutError',
    error: errorWith('Request timed out', { name: 'TimeoutError' }),
    tag: 'network.transient',
  },

  {
    name: 'AbortError (cancellation is not classified here)',
    error: errorWith('This operation was aborted', { name: 'AbortError' }),
    tag: undefined,
  },
  {
    name: 'TypeError from a bug',
    error: new TypeError("Cannot read properties of undefined (reading 'x')"),
    tag: undefined,
  },
  {
    name: 'AWS AccessDenied 403',
    error: errorWith('Access Denied', {
      name: 'AccessDenied',
      $fault: 'client',
      $metadata: { httpStatusCode: 403 },
    }),
    tag: undefined,
  },
  {
    name: 'Provider 404 plain object',
    error: {
      status_code: 404,
      error_type: 'member_not_found',
      error_message: 'Member could not be found',
    },
    tag: undefined,
  },
  {
    name: 'HTTP 500 without a retryable marker',
    error: errorWith('Internal Server Error', { status: 500 }),
    tag: undefined,
  },
  {
    name: 'Anthropic mid-stream internalServerException, JSON only in Error.message',
    error: new Error(
      '{"type":"error","error":{"type":"internalServerException","message":"The system encountered an unexpected error during processing. Try your request again."}}',
    ),
    tag: 'provider.unavailable',
  },
  {
    name: 'Anthropic mid-stream serviceUnavailableException, JSON only in Error.message',
    error: new Error(
      '{"type":"error","error":{"type":"serviceUnavailableException","message":"Bedrock is unable to process your request."}}',
    ),
    tag: 'provider.unavailable',
  },
  {
    name: 'plain Bedrock unavailable copy stays a defect',
    error: new Error('Bedrock is unable to process your request.'),
    tag: undefined,
  },
  {
    name: 'plain processing-error copy stays a defect',
    error: new Error(
      'The system encountered an unexpected error during processing. Try your request again.',
    ),
    tag: undefined,
  },
  {
    name: 'plain Internal server error stays a defect',
    error: new Error('Internal server error'),
    tag: undefined,
  },
  {
    name: 'plain Request timeout stays a defect',
    error: new Error('Request timeout'),
    tag: undefined,
  },
  {
    name: 'non-transient errno',
    error: errorWith('no such file', { code: 'ENOENT' }),
    tag: undefined,
  },
  {
    name: 'numeric code without gRPC fields',
    error: errorWith('custom', { code: 8 }),
    tag: undefined,
  },
  { name: 'thrown string', error: 'boom', tag: undefined },
  { name: 'null', error: null, tag: undefined },
];

describe('classifyThrow', () => {
  it.each(CASES)(
    '$name',
    ({ error, tag, providerCode, retryAfterMs: expectedRetryAfterMs }) => {
      const failure = classifyThrow(error, CONTEXT);
      expect(failure?.tag).toBe(tag);
      if (tag === undefined) return;
      expect(isFailure(failure)).toBe(true);
      expect(failure?.kind).toBe('operational');
      expect(failure?.source).toBe(CONTEXT.source);
      expect(failure?.retryHint).toBe('transient');
      if (providerCode !== undefined) {
        expect(failure?.providerCode).toBe(providerCode);
      }
      if (expectedRetryAfterMs !== undefined) {
        expect(failure?.retryAfterMs).toBe(expectedRetryAfterMs);
      }
    },
  );

  it('leaves providerCode unset rather than reporting a generic name', () => {
    const error = errorWith('socket hang up', { name: 'Error' });
    expect(classifyThrow(error, CONTEXT)?.providerCode).toBeUndefined();
  });

  it('keeps the thrown error as cause', () => {
    const error = new Error('socket hang up');
    expect(classifyThrow(error, CONTEXT)?.cause).toBe(error);
  });

  it('reads an HTTP-date retry-after as a delay from now', () => {
    const error = errorWith('throttled', {
      status: 429,
      headers: { 'Retry-After': new Date(Date.now() + 20_000).toUTCString() },
    });
    const failure = classifyThrow(error, CONTEXT);
    expect(failure?.retryAfterMs).toBeGreaterThan(10_000);
    expect(failure?.retryAfterMs).toBeLessThanOrEqual(20_000);
  });

  it('bounds the cause walk', () => {
    let error: Error = new Error('socket hang up');
    for (let i = 0; i < 6; i++) {
      error = errorWith(`wrapper ${i}`, { cause: error });
    }
    expect(classifyThrow(error, CONTEXT)).toBeUndefined();
  });

  it('terminates on a self-referential cause chain', () => {
    const error = new Error('loop') as Error & { cause?: unknown };
    error.cause = error;
    expect(classifyThrow(error, CONTEXT)).toBeUndefined();
  });
});

describe('detectors', () => {
  it('isTransientNetworkError matches errno codes, TimeoutError and message needles along the chain', () => {
    expect(
      isTransientNetworkError(errorWith('read', { code: 'ECONNRESET' })),
    ).toBe(true);
    expect(
      isTransientNetworkError(errorWith('x', { name: 'TimeoutError' })),
    ).toBe(true);
    expect(isTransientNetworkError(new Error('socket hang up'))).toBe(true);
    expect(
      isTransientNetworkError(
        errorWith('wrapped', {
          cause: errorWith('inner', { code: 'UND_ERR_SOCKET' }),
        }),
      ),
    ).toBe(true);
  });

  it('isTransientNetworkError rejects unrelated errors', () => {
    expect(isTransientNetworkError(new Error('boom'))).toBe(false);
    expect(isTransientNetworkError(errorWith('dup', { code: '23505' }))).toBe(
      false,
    );
    expect(isTransientNetworkError(undefined)).toBe(false);
  });
});

describe('retryAfterMs from the SDK field', () => {
  it('reads retryAfterSeconds', () => {
    expect(retryAfterMs({ retryAfterSeconds: 30 })).toBe(30_000);
  });

  it('prefers it over a retry-after header', () => {
    expect(
      retryAfterMs({ retryAfterSeconds: 30, headers: { 'retry-after': '5' } }),
    ).toBe(30_000);
  });

  it.each([
    ['a negative value', { retryAfterSeconds: -1 }],
    ['a non-finite value', { retryAfterSeconds: Number.POSITIVE_INFINITY }],
    ['a non-numeric value', { retryAfterSeconds: 'soon' }],
  ])('ignores %s and falls through', (_case, obj) => {
    expect(retryAfterMs(obj)).toBeUndefined();
  });
});
