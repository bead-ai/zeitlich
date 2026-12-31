import {
  BusinessFailure,
  classifyThrow,
  Err,
  type Failure,
  LlmBlocked,
  LlmContextExceeded,
  LlmDeadlineExceeded,
  LlmEmptyResponse,
  LlmNoToolCall,
  LlmOverloaded,
  LlmRateLimited,
  LlmRequestTimeout,
  LlmSchemaInvalid,
  LlmSemanticsInvalid,
  LlmTruncated,
  Ok,
  OperationalFailure,
  type Result,
  stampErrorId,
  UnknownDefect,
} from '../../shared/errors/index.ts';

import {
  MAX_NEXT_RETRY_DELAY_MS,
  MIN_NEXT_RETRY_DELAY_MS,
  toApplicationFailure,
  unwrap,
} from '../application-failure.ts';
import { decodeFailure } from '../decode.ts';
import { findFailureEnvelope } from '../payload.ts';

import { ApplicationFailure } from '@temporalio/common';
import { describe, expect, it } from 'vitest';

class SampleNotFound extends BusinessFailure('sample.not_found') {
  readonly keyHash: string;

  constructor(keyHash: string) {
    super('object not found', { publicDetails: { keyHash } });
    this.keyHash = keyHash;
  }
}

class SampleUnavailable extends OperationalFailure('sample.unavailable') {
  constructor(retryAfterMs?: number) {
    super('sample unavailable', { retryHint: 'transient', retryAfterMs });
  }
}

describe('toApplicationFailure', () => {
  it('a business failure is non-retryable and carries the V1 payload', () => {
    const failure = toApplicationFailure(new SampleNotFound('abc'));
    expect(failure).toBeInstanceOf(ApplicationFailure);
    expect(failure.message).toBe('object not found');
    expect(failure.type).toBe('sample.not_found');
    expect(failure.nonRetryable).toBe(true);
    expect(failure.nextRetryDelay).toBeUndefined();
    expect(findFailureEnvelope(failure.details).unwrap()).toMatchObject({
      tag: 'sample.not_found',
      kind: 'business',
      diagnostics: { message: 'object not found' },
      public: { details: { keyHash: 'abc' } },
    });
  });

  it('never serializes the cause', () => {
    class WithCause extends BusinessFailure('sample.with_cause') {}
    const failure = toApplicationFailure(
      new WithCause('x', { cause: new Error('provider said: secret') }),
    );
    expect(failure.cause).toBeUndefined();
    expect(JSON.stringify(failure.details)).not.toContain('secret');
  });

  describe('no explicit retrySafety', () => {
    it('an operational failure without a legacy type follows its kind', () => {
      const failure = toApplicationFailure(new SampleUnavailable());
      expect(failure.nonRetryable).toBe(false);
      expect(failure.type).toBe('sample.unavailable');
    });

    it('is still BENIGN — the category tracks the failure, not the retry decision', () => {
      expect(toApplicationFailure(new SampleNotFound('k')).category).toBe(
        'BENIGN',
      );
      expect(toApplicationFailure(new SampleUnavailable()).category).toBe(
        'BENIGN',
      );
    });

    it('carries the tag as the wire type and in the envelope', () => {
      const throttled = classifyThrow(
        Object.assign(new Error('429'), { status: 429 }),
        { source: 'bedrock' },
      );
      const failure = toApplicationFailure(throttled as Failure);
      expect(failure.type).toBe('provider.throttled');
      expect(failure.nonRetryable).toBe(false);
      const envelope = findFailureEnvelope(failure.details).unwrap();
      expect(envelope).toMatchObject({
        tag: 'provider.throttled',
        diagnostics: { source: 'bedrock' },
      });
      expect(envelope.public).toBeUndefined();
    });

    it('clamps retryAfterMs into nextRetryDelay for retryable failures', () => {
      expect(
        toApplicationFailure(new SampleUnavailable(30_000)).nextRetryDelay,
      ).toBe(30_000);
      expect(
        toApplicationFailure(new SampleUnavailable(10)).nextRetryDelay,
      ).toBe(MIN_NEXT_RETRY_DELAY_MS);
      expect(
        toApplicationFailure(new SampleUnavailable(10 * 60_000)).nextRetryDelay,
      ).toBe(MAX_NEXT_RETRY_DELAY_MS);
    });
  });

  describe("retrySafety: 'never'", () => {
    it('a business failure is non-retryable either way', () => {
      expect(toApplicationFailure(new SampleNotFound('k')).nonRetryable).toBe(
        true,
      );
      expect(
        toApplicationFailure(new SampleNotFound('k'), { retrySafety: 'never' })
          .nonRetryable,
      ).toBe(true);
    });

    it('makes an operational failure non-retryable with no delay', () => {
      const failure = toApplicationFailure(new SampleUnavailable(5000), {
        retrySafety: 'never',
      });
      expect(failure.nonRetryable).toBe(true);
      expect(failure.nextRetryDelay).toBeUndefined();
    });

    it('marks the failure BENIGN, so the SDK per-attempt line drops to DEBUG', () => {
      expect(
        toApplicationFailure(new SampleNotFound('k'), {
          retrySafety: 'never',
        }).category,
      ).toBe('BENIGN');
    });
  });

  it('rejects a plain object shaped like a Failure', () => {
    const lookAlike = {
      tag: 'sample.not_found',
      kind: 'business',
      message: 'm',
    } as unknown as Failure;
    expect(() => toApplicationFailure(lookAlike)).toThrow(TypeError);
  });
});

describe('unwrap', () => {
  it('returns the Ok value', () => {
    const result: Result<number, Failure> = Ok(7);
    expect(unwrap(result)).toBe(7);
  });

  it('throws the ApplicationFailure for an Err failure', () => {
    const result: Result<number, Failure> = Err(new SampleNotFound('k'));
    expect(() => unwrap(result, { retrySafety: 'never' })).toThrow(
      ApplicationFailure,
    );
  });
});

describe('a carried defect', () => {
  // Wrapping it would stamp the failure BENIGN, dropping the SDK's per-attempt
  // breadcrumb to DEBUG, and would put `defect.unknown` on the wire. Throwing
  // the cause keeps a raw throw's behaviour exactly.
  const boom = new TypeError('cannot read properties of undefined');

  it('throws the original error rather than converting it', () => {
    expect(() => toApplicationFailure(new UnknownDefect(boom))).toThrow(boom);
  });

  it('throws it through the activity-boundary unwrap too', () => {
    expect(() => unwrap(Err(new UnknownDefect(boom)))).toThrow(boom);
  });
});

describe('the llm domain on the wire', () => {
  // One tag per rule, so the split is a `zeitlich.failure{tag}` dimension rather
  // than something only a log carries.
  it.each([
    [new LlmRateLimited('anthropic'), 'llm.rate_limited'],
    [new LlmOverloaded('anthropic'), 'llm.overloaded'],
    [new LlmDeadlineExceeded('gemini'), 'llm.deadline_exceeded'],
    [new LlmRequestTimeout('gemini'), 'llm.request_timeout'],
    [new LlmEmptyResponse('gemini'), 'llm.empty_response'],
    [new LlmBlocked('gemini', 'SAFETY'), 'llm.blocked'],
    [new LlmNoToolCall('m'), 'llm.no_tool_call'],
    [new LlmSchemaInvalid('m'), 'llm.schema_invalid'],
    [new LlmSemanticsInvalid('m'), 'llm.semantics_invalid'],
    [new LlmTruncated('m'), 'llm.truncated'],
  ] as const)(
    '%s stays retryable and decodes as operational, so the sink warns',
    (failure, tag) => {
      const thrown = toApplicationFailure(failure);

      expect(thrown.type).toBe(tag);
      expect(thrown.nonRetryable).toBe(false);
      expect(thrown.category).toBe('BENIGN');
    },
  );

  // The one withheld outcome a retry cannot clear.
  it('refuses to retry a context overflow', () => {
    const thrown = toApplicationFailure(new LlmContextExceeded('anthropic'));

    expect(thrown.type).toBe('llm.context_exceeded');
    expect(thrown.nonRetryable).toBe(true);
    expect(thrown.category).toBe('BENIGN');
  });
});

describe('toApplicationFailure error id', () => {
  it('stamps an id the envelope carries across the boundary', () => {
    const failure = new SampleUnavailable();

    const envelope = findFailureEnvelope(toApplicationFailure(failure).details);

    expect(envelope.ok).toBe(true);
    expect(envelope.unwrap().errorId).toEqual(expect.any(String));
    expect(envelope.unwrap().errorId).toBe(failure.errorId);
  });

  // Otherwise an API sink hands the client one id and the history records another.
  it('keeps an id the failure already carries', () => {
    const failure = new SampleUnavailable();
    const first = stampErrorId(failure);

    const envelope = findFailureEnvelope(toApplicationFailure(failure).details);

    expect(envelope.unwrap().errorId).toBe(first);
  });

  it('round-trips the id back through decodeFailure', () => {
    const failure = new SampleUnavailable();

    const decoded = decodeFailure(toApplicationFailure(failure));

    expect(decoded.tag).toBe('Application');
    if (decoded.tag !== 'Application') return;
    expect(decoded.failure.errorId).toBe(failure.errorId);
  });
});

describe('toApplicationFailure with a failure that cannot hold an id', () => {
  // `stampErrorId` returns an id for a non-extensible failure without setting
  // it. Reading the id back off the failure would therefore lose it, and every
  // later boundary would mint a different one for the same occurrence.
  it('carries the stamped id even when the failure is frozen', () => {
    const failure = Object.freeze(new SampleUnavailable());

    const envelope = findFailureEnvelope(toApplicationFailure(failure).details);

    expect(failure.errorId).toBeUndefined();
    expect(envelope.unwrap().errorId).toEqual(expect.any(String));
  });
});

describe('toApplicationFailure retry hint', () => {
  class SamplePermanent extends OperationalFailure('sample.permanent') {
    constructor() {
      super('will not clear on its own', { retryHint: 'permanent' });
    }
  }

  class SampleTransient extends OperationalFailure('sample.transient') {
    constructor(retryAfterMs?: number) {
      super('drains', { retryHint: 'transient', retryAfterMs });
    }
  }

  it('stops retrying a permanent operational failure', () => {
    expect(toApplicationFailure(new SamplePermanent()).nonRetryable).toBe(true);
  });

  // A ceiling that drains must keep retrying, spaced out far enough to
  // outlast the drain.
  it('keeps retrying a transient one, at the delay it asked for', () => {
    const applicationFailure = toApplicationFailure(
      new SampleTransient(30_000),
    );

    expect(applicationFailure.nonRetryable).toBe(false);
    expect(applicationFailure.nextRetryDelay).toBe(30_000);
  });

  it('leaves the activity policy in charge when no hint is given', () => {
    expect(toApplicationFailure(new SampleUnavailable()).nonRetryable).toBe(
      false,
    );
  });
});
