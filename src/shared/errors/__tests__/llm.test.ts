import {
  classifyAnthropicResponse,
  classifyGeminiResponse,
  classifyLlmThrow,
  classifyThrow,
  isFailure,
  isGeminiResponseEmpty,
  unusableAnthropicResponse,
} from '../index.ts';
import { geminiInternalApiError } from './fixtures/gemini-internal-api-error.ts';

import { describe, expect, it } from 'vitest';

const CONTEXT = { source: 'gemini' } as const;

function errorWith(message: string, props: Record<string, unknown>): Error {
  return Object.assign(new Error(message), props);
}

/**
 * `@google/genai` stringifies the whole error body into the message and keeps
 * only a numeric `status` on the object.
 */
function googleApiError(status: number, body: string, prefix = ''): Error {
  return errorWith(`${prefix}${body}`, { name: 'ApiError', status });
}

/** The body the production deadline failures carry, verbatim. */
const DEADLINE_BODY =
  '{"error":{"code":504,"message":"Deadline expired before operation could complete.","status":"DEADLINE_EXCEEDED"}}';

/** An `APIError` from `@anthropic-ai/sdk`, which never sets `name`. */
function anthropicApiError(
  status: number | undefined,
  type: string,
  extra: Record<string, unknown> = {},
): Error {
  const body = { type: 'error', error: { type, message: 'upstream said no' } };
  return errorWith(JSON.stringify(body), {
    status,
    type,
    error: body,
    ...extra,
  });
}

interface Case {
  readonly name: string;
  readonly error: unknown;
  readonly tag: string | undefined;
  readonly retryAfterMs?: number;
}

const CASES: readonly Case[] = [
  {
    name: 'Gemini 504 deadline expired',
    error: googleApiError(504, DEADLINE_BODY),
    tag: 'llm.deadline_exceeded',
  },
  {
    name: 'Gemini 504 deadline expired, streamed form',
    error: googleApiError(
      504,
      DEADLINE_BODY,
      'got status: DEADLINE_EXCEEDED. ',
    ),
    tag: 'llm.deadline_exceeded',
  },
  {
    name: 'Gemini 429 resource exhausted',
    error: googleApiError(
      429,
      '{"error":{"code":429,"message":"Quota exceeded.","status":"RESOURCE_EXHAUSTED"}}',
    ),
    tag: 'llm.rate_limited',
  },
  {
    name: 'Gemini 503 falls through to the generic classifier',
    error: googleApiError(
      503,
      '{"error":{"code":503,"message":"The service is unavailable.","status":"UNAVAILABLE"}}',
    ),
    tag: 'provider.unavailable',
  },
  {
    name: 'Gemini 500 INTERNAL, body nested as text',
    error: geminiInternalApiError(),
    tag: 'provider.unavailable',
  },
  {
    name: 'Gemini HTTP 500 without canonical INTERNAL stays a defect',
    error: googleApiError(
      500,
      '{"error":{"code":500,"message":"Internal Server Error","status":"Internal Server Error"}}',
    ),
    tag: undefined,
  },
  {
    name: 'Anthropic 429 rate limit, carrying Retry-After',
    error: anthropicApiError(429, 'rate_limit_error', {
      headers: { 'retry-after': '30' },
    }),
    tag: 'llm.rate_limited',
    retryAfterMs: 30_000,
  },
  {
    name: 'Anthropic 529 overloaded',
    error: anthropicApiError(529, 'overloaded_error'),
    tag: 'llm.overloaded',
  },
  {
    name: 'Bedrock throttle flattened into a mid-stream error frame',
    error: errorWith(
      '{"type":"error","error":{"type":"api_error","message":"ThrottlingException"}}',
      {
        type: 'api_error',
        error: {
          type: 'error',
          error: { type: 'api_error', message: 'ThrottlingException' },
        },
      },
    ),
    tag: 'llm.rate_limited',
  },
  {
    name: 'Bedrock stream error flattened into a mid-stream error frame',
    error: errorWith(
      '{"type":"error","error":{"type":"api_error","message":"ModelStreamErrorException"}}',
      {
        type: 'api_error',
        error: {
          type: 'error',
          error: { type: 'api_error', message: 'ModelStreamErrorException' },
        },
      },
    ),
    tag: 'provider.unavailable',
  },
  {
    name: 'Anthropic mid-stream api_error, JSON only in Error.message',
    error: new Error(
      '{"type":"error","error":{"details":null,"type":"api_error","message":"Internal server error"},"request_id":"req_synthetic"}',
    ),
    tag: 'provider.unavailable',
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
    name: 'Anthropic mid-stream internalServerException, inner error on the throw',
    error: errorWith(
      '{"type":"error","error":{"type":"internalServerException","message":"The system encountered an unexpected error during processing. Try your request again."}}',
      {
        type: 'internalServerException',
        error: {
          type: 'internalServerException',
          message:
            'The system encountered an unexpected error during processing. Try your request again.',
        },
      },
    ),
    tag: 'provider.unavailable',
  },
  {
    name: 'Anthropic mid-stream api_error, inner error on the throw',
    error: errorWith(
      '{"type":"error","error":{"details":null,"type":"api_error","message":"Internal server error"},"request_id":"req_synthetic"}',
      {
        type: 'api_error',
        error: {
          details: null,
          type: 'api_error',
          message: 'Internal server error',
        },
        request_id: 'req_synthetic',
      },
    ),
    tag: 'provider.unavailable',
  },
  {
    name: 'dropped connection mid-request',
    error: errorWith('socket hang up', { code: 'ECONNRESET' }),
    tag: 'network.transient',
  },

  // A model provider rejecting the request is our prompt or our credentials,
  // so it stays a defect and keeps flying with its stack. The context-window
  // sentences and the request-size 413 are the exception below.
  {
    name: 'Anthropic 400 invalid request stays a defect',
    error: anthropicApiError(400, 'invalid_request_error'),
    tag: undefined,
  },
  {
    name: 'Anthropic 401 authentication stays a defect',
    error: anthropicApiError(401, 'authentication_error'),
    tag: undefined,
  },
  {
    name: 'Gemini 400 invalid argument stays a defect',
    error: googleApiError(
      400,
      '{"error":{"code":400,"message":"Unsupported MIME type.","status":"INVALID_ARGUMENT"}}',
    ),
    tag: undefined,
  },
  {
    name: 'Gemini 404 unknown model stays a defect',
    error: googleApiError(
      404,
      '{"error":{"code":404,"message":"Publisher Model not found.","status":"NOT_FOUND"}}',
    ),
    tag: undefined,
  },
  {
    name: 'a bug',
    error: new TypeError('x is not a function'),
    tag: undefined,
  },
  {
    name: 'Buffer.toString past the V8 cap stays a defect',
    error: Object.assign(
      new Error('Cannot create a string longer than 0x1fffffe8 characters'),
      {
        stack:
          'Error: Cannot create a string longer than 0x1fffffe8 characters\n    at Buffer.toString (node:buffer:1000:11)',
      },
    ),
    tag: undefined,
  },
];

describe('classifyLlmThrow', () => {
  it.each(CASES)('$name', ({ error, tag, retryAfterMs }) => {
    const failure = classifyLlmThrow(error, CONTEXT);
    expect(failure?.tag).toBe(tag);
    if (tag === undefined) return;
    expect(isFailure(failure)).toBe(true);
    expect(failure?.kind).toBe('operational');
    if (failure?.kind !== 'operational') return;
    expect(failure.source).toBe(CONTEXT.source);
    expect(failure.retryHint).toBe('transient');
    if (retryAfterMs !== undefined) {
      expect(failure.retryAfterMs).toBe(retryAfterMs);
    }
  });

  it('reads a Gemini INTERNAL 500 the generic classifier leaves unclassified', () => {
    const error = geminiInternalApiError();

    expect(classifyThrow(error, CONTEXT)).toBeUndefined();
    const failure = classifyLlmThrow(error, CONTEXT);
    expect(failure).toMatchObject({
      tag: 'provider.unavailable',
      kind: 'operational',
      source: 'gemini',
      retryHint: 'transient',
      providerCode: 'ApiError',
      cause: error,
    });
  });

  it('splits an outcome the generic classifier collapses', () => {
    // Why the provider detectors run first. To `classifyThrow` a Vertex
    // deadline is an indistinguishable 504, which reads as "the provider is
    // down" rather than "this prompt is too slow". Deleting the inversion
    // fails here rather than quietly changing what an alert means.
    const error = googleApiError(504, DEADLINE_BODY);

    expect(classifyThrow(error, CONTEXT)?.tag).toBe('provider.unavailable');
    expect(classifyLlmThrow(error, CONTEXT)?.tag).toBe('llm.deadline_exceeded');
  });

  it('keeps the thrown error as cause', () => {
    const error = googleApiError(504, DEADLINE_BODY);
    expect(classifyLlmThrow(error, CONTEXT)?.cause).toBe(error);
  });

  it('classifies an undici JSON body past the V8 string cap as non-retryable', () => {
    const error = new Error(
      'Cannot create a string longer than 0x1fffffe8 characters',
    );
    error.stack = [
      'Error: Cannot create a string longer than 0x1fffffe8 characters',
      '    at TextDecoder.decode (node:internal/encoding:494:28)',
      '    at utf8DecodeBytes (node:internal/deps/undici/undici:4304:34)',
      '    at parseJSONFromBytes (node:internal/deps/undici/undici:4394:25)',
      '    at successSteps (node:internal/deps/undici/undici:7048:27)',
    ].join('\n');

    expect(classifyThrow(error, CONTEXT)).toBeUndefined();
    const failure = classifyLlmThrow(error, CONTEXT);
    expect(failure?.tag).toBe('llm.response_too_large');
    if (failure?.tag !== 'llm.response_too_large') return;
    expect(failure.kind).toBe('business');
    expect(failure.source).toBe(CONTEXT.source);
    expect(failure.userMessage).toBe(
      'The model response was too large to read.',
    );
    expect(failure.cause).toBe(error);
  });

  it('classifies an Anthropic 400 for an input past the context window as non-retryable', () => {
    const error = errorWith(
      '400 prompt is too long: 1667131 tokens > 1000000 maximum',
      {
        status: 400,
        error: {
          message: 'prompt is too long: 1667131 tokens > 1000000 maximum',
        },
      },
    );

    expect(classifyThrow(error, CONTEXT)).toBeUndefined();
    const failure = classifyLlmThrow(error, CONTEXT);
    expect(failure?.tag).toBe('llm.context_exceeded');
    if (failure?.tag !== 'llm.context_exceeded') return;
    expect(failure.kind).toBe('business');
    expect(failure.source).toBe(CONTEXT.source);
    expect(failure.userMessage).toBe(
      'There was too much material for the model to consider at once.',
    );
    expect(failure.cause).toBe(error);
  });

  it('classifies a Bedrock 400 whose body is exactly "Input is too long." as non-retryable', () => {
    const error = errorWith('400 Input is too long.', {
      name: 'BadRequestError',
      status: 400,
      error: { message: 'Input is too long.' },
    });

    expect(classifyThrow(error, CONTEXT)).toBeUndefined();
    const failure = classifyLlmThrow(error, CONTEXT);
    expect(failure?.tag).toBe('llm.context_exceeded');
    if (failure?.tag !== 'llm.context_exceeded') return;
    expect(failure.kind).toBe('business');
    expect(failure.source).toBe(CONTEXT.source);
    expect(failure.userMessage).toBe(
      'There was too much material for the model to consider at once.',
    );
    expect(failure.cause).toBe(error);
  });

  it('leaves a 400 that extends the Bedrock sentence as a defect', () => {
    const error = errorWith('400 Input is too long. Reduce the input.', {
      status: 400,
      error: { message: 'Input is too long. Reduce the input.' },
    });
    expect(classifyLlmThrow(error, CONTEXT)).toBeUndefined();
  });

  it('classifies an Anthropic 413 request_too_large as non-retryable', () => {
    const body = {
      type: 'error',
      error: {
        type: 'request_too_large',
        message: 'Request exceeds the maximum allowed size',
      },
    };
    const error = errorWith(`413 ${JSON.stringify(body)}`, {
      name: 'ContentTooLargeError',
      status: 413,
      error: body,
      apiMessage: 'Request exceeds the maximum allowed size',
      type: 'request_too_large',
    });

    expect(classifyThrow(error, CONTEXT)).toBeUndefined();
    const failure = classifyLlmThrow(error, CONTEXT);
    expect(failure?.tag).toBe('llm.context_exceeded');
    if (failure?.tag !== 'llm.context_exceeded') return;
    expect(failure.kind).toBe('business');
    expect(failure.source).toBe(CONTEXT.source);
    expect(failure.userMessage).toBe(
      'There was too much material for the model to consider at once.',
    );
    expect(failure.cause).toBe(error);
  });

  it('leaves a 413 that changes the request-size sentence as a defect', () => {
    const body = {
      type: 'error',
      error: {
        type: 'request_too_large',
        message: 'Request exceeds the maximum allowed size. Reduce it.',
      },
    };
    const error = errorWith(`413 ${JSON.stringify(body)}`, {
      name: 'ContentTooLargeError',
      status: 413,
      error: body,
      type: 'request_too_large',
    });
    expect(classifyLlmThrow(error, CONTEXT)).toBeUndefined();
  });

  it('leaves a 400 that only mentions a long prompt as a defect', () => {
    const error = errorWith('400 prompt is too long', {
      status: 400,
      error: { type: 'invalid_request_error', message: 'prompt is too long' },
    });
    expect(classifyLlmThrow(error, CONTEXT)).toBeUndefined();
  });

  it('finds a provider status wrapped one level down', () => {
    const failure = classifyLlmThrow(
      errorWith('activity failed', {
        cause: googleApiError(504, DEADLINE_BODY),
      }),
      CONTEXT,
    );
    expect(failure?.tag).toBe('llm.deadline_exceeded');
  });
});

describe('classifyGeminiResponse', () => {
  it.each([
    ['SAFETY', 'llm.blocked'],
    ['PROHIBITED_CONTENT', 'llm.blocked'],
    ['RECITATION', 'llm.blocked'],
    ['MAX_TOKENS', 'llm.truncated'],
  ])('reports finishReason %s as %s', (finishReason, tag) => {
    const failure = classifyGeminiResponse(
      { candidates: [{ finishReason }] },
      CONTEXT,
    );
    // Operational, so the activity policy re-rolls the model. A refusal is not
    // deterministic, and two activities already rely on the next attempt.
    expect(failure?.tag).toBe(tag);
    expect(failure?.kind).toBe('operational');
    expect(failure?.retryHint).toBe('transient');
  });

  it('names the provider and its block reason', () => {
    const failure = classifyGeminiResponse(
      { promptFeedback: { blockReason: 'SAFETY' }, candidates: [] },
      CONTEXT,
    );
    expect(failure?.tag).toBe('llm.blocked');
    expect(failure?.source).toBe('gemini');
    expect(failure?.message).toContain('SAFETY');
  });

  it.each([
    { candidates: [{ finishReason: 'STOP' }] },
    { candidates: [] },
    {},
    undefined,
  ])('passes a usable response through: %j', (response) => {
    expect(classifyGeminiResponse(response, CONTEXT)).toBeUndefined();
  });
});

describe('isGeminiResponseEmpty', () => {
  const withText = {
    candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] } }],
  };
  const withFunctionCall = {
    candidates: [
      { content: { role: 'model', parts: [{ functionCall: { name: 'f' } }] } },
    ],
  };

  it.each([
    ['a text answer', withText],
    ['a tool call and no text', withFunctionCall],
    [
      'the sentinel followed by JSON',
      {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: '<bos>{"ok":true}' }],
            },
          },
        ],
      },
    ],
    [
      'a function call beside the sentinel',
      {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: '<bos>' }, { functionCall: { name: 'f' } }],
            },
          },
        ],
      },
    ],
  ])('accepts %s', (_name, response) => {
    expect(isGeminiResponseEmpty(response)).toBe(false);
  });

  it.each([
    ['no candidates key', {}],
    ['an empty candidate list', { candidates: [] }],
    ['a candidate with no content', { candidates: [{}] }],
    [
      'a candidate whose parts are empty',
      { candidates: [{ content: { role: 'model', parts: [] } }] },
    ],
    ['nothing at all', undefined],
    [
      'a 200 whose only text is the bos sentinel',
      {
        candidates: [
          { content: { role: 'model', parts: [{ text: '<bos>' }] } },
        ],
      },
    ],
    [
      'a thought part beside a bos answer',
      {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ thought: true, text: 'planning' }, { text: '<bos>' }],
            },
          },
        ],
      },
    ],
  ])('reports %s as empty', (_name, response) => {
    expect(isGeminiResponseEmpty(response)).toBe(true);
  });
});

describe('classifyAnthropicResponse', () => {
  it.each([
    ['refusal', 'llm.blocked', 'operational'],
    ['max_tokens', 'llm.truncated', 'operational'],
    // In the SDK's own `StopReason` union: the input did not fit, so a larger
    // `max_tokens` cannot help and no retry clears it.
    ['model_context_window_exceeded', 'llm.context_exceeded', 'business'],
    ['schema_enforcement_failed', 'llm.schema_invalid', 'operational'],
  ])('reports stop_reason %s as %s', (stopReason, tag, kind) => {
    const failure = classifyAnthropicResponse(
      { stop_reason: stopReason },
      CONTEXT,
    );
    expect(failure?.tag).toBe(tag);
    expect(failure?.kind).toBe(kind);
  });

  it.each([{ stop_reason: 'end_turn' }, { stop_reason: 'tool_use' }, {}])(
    'passes a usable message through: %j',
    (message) => {
      expect(classifyAnthropicResponse(message, CONTEXT)).toBeUndefined();
    },
  );
});

describe('unusableAnthropicResponse', () => {
  it.each([
    ['refusal', 'llm.blocked'],
    ['model_context_window_exceeded', 'llm.context_exceeded'],
    ['schema_enforcement_failed', 'llm.schema_invalid'],
  ])(
    'reports stop_reason %s, which leaves the caller nothing',
    (stopReason, tag) => {
      expect(
        unusableAnthropicResponse({ stop_reason: stopReason }, CONTEXT)?.tag,
      ).toBe(tag);
    },
  );

  it('hands a truncated message back for the caller to judge', () => {
    // The turn's complete tool calls are still in `content`, so whether it is
    // recoverable belongs to the caller. A service that raised it would make
    // that decision for every call site.
    expect(
      unusableAnthropicResponse({ stop_reason: 'max_tokens' }, CONTEXT),
    ).toBeUndefined();
  });
});
