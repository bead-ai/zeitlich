import {
  BusinessFailure,
  conditionOf,
  Err,
  encodeFailureEnvelope,
  FAILURE_ENVELOPE_LIMITS,
  FAILURE_ENVELOPE_TYPE,
  type FailureEnvelopeV1,
  FailureEnvelopeV1Schema,
  type FieldIssue,
  handledFailure,
  isFailure,
  isForbiddenPublicDetailKey,
  isUnknownDefect,
  NetworkTransient,
  Ok,
  OperationalFailure,
  PUBLIC_FAILURE_LIMITS,
  type PublicDetailValue,
  PublicFailureDataSchema,
  parseFailureEnvelope,
  ResultError,
  readErrorId,
  sourceOf,
  stampErrorId,
  TAG_PATTERN,
  toPublicFailure,
  UNKNOWN_DEFECT_TAG,
  UnknownDefect,
  unreachable,
  unwrap,
} from '../index.ts';

import { describe, expect, it } from 'vitest';

class SampleNotFound extends BusinessFailure('sample.not_found') {
  readonly keyHash: string;

  constructor(keyHash: string) {
    super('object not found', {
      userMessage: 'That file no longer exists',
      publicDetails: { keyHash },
    });
    this.keyHash = keyHash;
  }
}

class SampleThrottled extends OperationalFailure('sample.throttled') {
  constructor(retryAfterMs?: number) {
    super('provider throttled the request', {
      retryHint: 'transient',
      retryAfterMs,
      providerCode: '429',
    });
  }
}

describe('failure variants', () => {
  it('a business variant carries kind, tag, copy and its typed properties', () => {
    const failure = new SampleNotFound('abc');
    expect(failure.kind).toBe('business');
    expect(failure.tag).toBe('sample.not_found');
    expect(failure.message).toBe('object not found');
    expect(failure.userMessage).toBe('That file no longer exists');
    expect(failure.publicDetails).toEqual({ keyHash: 'abc' });
    expect(failure.keyHash).toBe('abc');
    expect(isFailure(failure)).toBe(true);
  });

  it('an operational variant carries retry hints and the provider code', () => {
    const failure = new SampleThrottled(5000);
    expect(failure.kind).toBe('operational');
    expect(failure.retryHint).toBe('transient');
    expect(failure.retryAfterMs).toBe(5000);
    expect(failure.providerCode).toBe('429');
    expect(isFailure(failure)).toBe(true);
  });

  it('narrows a union on tag', () => {
    const failures: (SampleNotFound | SampleThrottled)[] = [
      new SampleNotFound('k'),
      new SampleThrottled(),
    ];
    const seen = failures.map((failure) => {
      switch (failure.tag) {
        case 'sample.not_found':
          return failure.keyHash;
        case 'sample.throttled':
          return failure.retryHint;
        default:
          return failure satisfies never;
      }
    });
    expect(seen).toEqual(['k', 'transient']);
  });

  it('keeps cause as local provenance', () => {
    const cause = new Error('boom');
    class WithCause extends OperationalFailure('sample.external') {}
    expect(new WithCause('x', { cause }).cause).toBe(cause);
  });

  it('supports static defaults and zero-arg construction on BusinessFailure', () => {
    class StaticBusiness extends BusinessFailure('sample.static_business', {
      message: 'Resource is locked',
      userMessage: 'This item cannot be edited.',
      field: 'status',
    }) {}

    const base = new StaticBusiness();
    expect(base.tag).toBe('sample.static_business');
    expect(base.message).toBe('Resource is locked');
    expect(base.userMessage).toBe('This item cannot be edited.');
    expect(base.field).toBe('status');

    const cause = new Error('lock held');
    const overridden = new StaticBusiness({
      cause,
      userMessage: 'Custom copy.',
      field: undefined,
    });
    expect(overridden.message).toBe('Resource is locked');
    expect(overridden.cause).toBe(cause);
    expect(overridden.userMessage).toBe('Custom copy.');
    expect(overridden.field).toBe('status');
  });

  it('merges option defaults on BusinessFailure when message stays required', () => {
    class MessageRequired extends BusinessFailure('sample.message_required', {
      userMessage: 'Default copy.',
      field: 'slug',
    }) {}

    const base = new MessageRequired('slug taken');
    expect(base.message).toBe('slug taken');
    expect(base.userMessage).toBe('Default copy.');
    expect(base.field).toBe('slug');

    const overridden = new MessageRequired('slug taken', {
      userMessage: 'Pick another slug.',
    });
    expect(overridden.userMessage).toBe('Pick another slug.');
    expect(overridden.field).toBe('slug');
  });

  it('supports retryHint and message defaults on OperationalFailure', () => {
    class TransientOp extends OperationalFailure('sample.transient_op', {
      retryHint: 'transient',
    }) {}

    expect(new TransientOp('pool busy').retryHint).toBe('transient');
    expect(
      new TransientOp('bad config', { retryHint: 'permanent' }).retryHint,
    ).toBe('permanent');

    class StaticOp extends OperationalFailure('sample.static_op', {
      message: 'Connection dropped',
      retryHint: 'transient',
    }) {}

    const cause = new Error('ECONNRESET');
    const instance = new StaticOp({ cause, providerCode: 'ECONNRESET' });
    expect(instance.message).toBe('Connection dropped');
    expect(instance.retryHint).toBe('transient');
    expect(instance.cause).toBe(cause);
    expect(instance.providerCode).toBe('ECONNRESET');
  });
});

describe('isFailure', () => {
  it('accepts instances of either base', () => {
    expect(isFailure(new SampleNotFound('k'))).toBe(true);
    expect(isFailure(new SampleThrottled())).toBe(true);
  });

  it('rejects look-alike plain objects, errors and primitives', () => {
    expect(isFailure({ tag: 'sample.not_found', kind: 'business' })).toBe(
      false,
    );
    expect(isFailure(new Error('x'))).toBe(false);
    expect(isFailure(undefined)).toBe(false);
    expect(isFailure('sample.not_found')).toBe(false);
  });
});

describe('TAG_PATTERN', () => {
  it.each([
    's3.not_found',
    'db.pool_exhausted',
    'auth.session_revoked',
    'report_run.run_not_found',
    'custom_field.duplicate_name',
  ])('accepts %s', (tag) => {
    expect(TAG_PATTERN.test(tag)).toBe(true);
  });

  it.each([
    'NotFound',
    's3',
    's3.',
    's3.not-found',
    'S3.not_found',
    's3.not_found.deep',
    ' s3.not_found',
    '_s3.not_found',
    's3_.not_found',
    'report__run.not_found',
    'report-run.not_found',
  ])('rejects %j', (tag) => {
    expect(TAG_PATTERN.test(tag)).toBe(false);
  });
});

describe('sourceOf / conditionOf', () => {
  it('split the tag at its dot', () => {
    const failure = new SampleNotFound('k');
    expect(sourceOf(failure)).toBe('sample');
    expect(conditionOf(failure)).toBe('not_found');
  });

  it('keep the whole condition when it contains underscores', () => {
    const tag = { tag: 'report_run.source_extract_type_mismatch' };
    expect(sourceOf(tag)).toBe('report_run');
    expect(conditionOf(tag)).toBe('source_extract_type_mismatch');
  });
});

describe('unwrap', () => {
  class UnwrapNotFound extends BusinessFailure('sample.not_found') {}

  it('returns the value of an Ok result', () => {
    expect(unwrap(Ok(42))).toBe(42);
  });

  it('throws the failure wrapped in ResultError by default', () => {
    const cause = new Error('root');
    const failure = new UnwrapNotFound('missing', { cause });
    let thrown: unknown;
    try {
      unwrap(Err(failure));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ResultError);
    const resultError = thrown as ResultError;
    expect(resultError.name).toBe('ResultError');
    expect(resultError.message).toBe('missing');
    expect(resultError.failure).toBe(failure);
    expect((resultError as { cause?: unknown }).cause).toBe(cause);
  });

  it('throws whatever the mapper returns', () => {
    class BoundaryError extends Error {}
    const failure = new UnwrapNotFound('missing');
    expect(() => unwrap(Err(failure), (f) => new BoundaryError(f.tag))).toThrow(
      BoundaryError,
    );
  });
});

describe('stampErrorId', () => {
  it('stamps a new id once and returns the same id on later calls', () => {
    const error = new Error('boom');
    const first = stampErrorId(error);
    expect(first).toMatch(/^[0-9a-f-]{32,36}$/);
    expect(readErrorId(error)).toBe(first);
    expect(stampErrorId(error)).toBe(first);
  });

  it('preserves an id set by an inner boundary', () => {
    const error = Object.assign(new Error('boom'), { errorId: 'inner-id' });
    expect(stampErrorId(error)).toBe('inner-id');
  });

  it('does not throw on a frozen error and still returns an id', () => {
    const error = Object.freeze(new Error('frozen'));
    const id = stampErrorId(error);
    expect(id).toBeTruthy();
    expect(readErrorId(error)).toBeUndefined();
  });

  it('does not throw on a sealed object', () => {
    const target = Object.seal({ message: 'sealed' });
    expect(() => stampErrorId(target)).not.toThrow();
  });

  it('returns an id for non-object throws without attaching anything', () => {
    expect(stampErrorId('boom')).toBeTruthy();
    expect(stampErrorId(null)).toBeTruthy();
  });

  it('ignores an empty or non-string errorId', () => {
    expect(readErrorId({ errorId: '' })).toBeUndefined();
    expect(readErrorId({ errorId: 42 })).toBeUndefined();
    const error = Object.assign(new Error('x'), { errorId: '' });
    expect(stampErrorId(error)).not.toBe('');
  });
});

describe('handledFailure', () => {
  class SampleMissing extends BusinessFailure('sample.missing') {
    override readonly userMessage = 'That sample is gone.';
  }

  it('projects the site, tag, kind and message a swallow log is grouped by', () => {
    expect(
      handledFailure('zip_unpack.sample_assignment', new SampleMissing('gone')),
    ).toEqual({
      site: 'zip_unpack.sample_assignment',
      failure: { tag: 'sample.missing', kind: 'business', message: 'gone' },
    });
  });

  it('records the cause message and leaves the Error itself out', () => {
    const context = handledFailure(
      'zip_unpack.entry_decompress',
      new NetworkTransient('kernel', {
        cause: new Error('ADM-ZIP: CRC32 checksum failed'),
      }),
    );

    expect(context).toEqual({
      site: 'zip_unpack.entry_decompress',
      failure: {
        tag: 'network.transient',
        kind: 'operational',
        message: 'transient network failure',
        causeMessage: 'ADM-ZIP: CRC32 checksum failed',
      },
    });
    expect(context).not.toHaveProperty('cause');
    expect(context.failure).not.toHaveProperty('cause');
  });

  it('keeps only the first 500 characters of a long cause message', () => {
    const context = handledFailure(
      'zip_unpack.entry_decompress',
      new SampleMissing('gone', {
        cause: new Error(`HEAD${'y'.repeat(496)}TAIL`),
      }),
    );

    expect(context.failure.causeMessage).toBe(`HEAD${'y'.repeat(496)}`);
  });

  it('sets no `surface`, which is what separates it from a sink report', () => {
    expect(
      handledFailure('docx_unpack.docx_origin', new SampleMissing('gone')),
    ).not.toHaveProperty('surface');
  });
});

const boom = new TypeError('cannot read properties of undefined');

describe('UnknownDefect', () => {
  it('holds the caught value and reads its message', () => {
    const defect = new UnknownDefect(boom);

    expect(defect.cause).toBe(boom);
    expect(defect.message).toBe(boom.message);
    expect(defect.tag).toBe(UNKNOWN_DEFECT_TAG);
    // Operational because a caller cannot tell an unclassifiable bug from an
    // unclassifiable provider outcome: both are retried or given up the same way.
    expect(defect.kind).toBe('operational');
    // No hint, so it keeps a raw throw's retry behaviour under the activity policy.
    expect(defect.retryHint).toBeUndefined();
  });

  it('carries a throw that is not an Error', () => {
    const defect = new UnknownDefect('just a string');

    expect(defect.cause).toBe('just a string');
    expect(defect.message).toBe('just a string');
  });

  it('recognises only itself', () => {
    expect(isUnknownDefect(new UnknownDefect(boom))).toBe(true);
  });
});

describe('boundary tools throw the cause', () => {
  it('unwrap throws the original error, not a ResultError', () => {
    expect(() => unwrap(Err(new UnknownDefect(boom)))).toThrow(boom);
    // Even with a mapper: the mapper answers for failures the code anticipated.
    expect(() =>
      unwrap(Err(new UnknownDefect(boom)), () => new Error('mapped')),
    ).toThrow(boom);
  });

  it('unwrap still returns an Ok value', () => {
    expect(unwrap(Ok('value'))).toBe('value');
  });

  it('a ResultError can never be built around one', () => {
    expect(() => new ResultError(new UnknownDefect(boom))).toThrow(boom);
  });

  // The one place a tag would reach the Temporal wire.
  it('the envelope encoder refuses to put the tag on the wire', () => {
    expect(() => encodeFailureEnvelope(new UnknownDefect(boom))).toThrow(boom);
  });

  it('handledFailure refuses to project one into a swallow log', () => {
    expect(() =>
      handledFailure('sample.step', new UnknownDefect(boom)),
    ).toThrow(boom);
  });
});

describe('unreachable', () => {
  it('throws, because a narrowed switch that named every tag cannot reach it', () => {
    expect(() => unreachable('surprise' as never)).toThrow(
      'Unreachable value: "surprise"',
    );
  });

  // A union that left a tag out sends that failure here at runtime.
  it('throws a failure as itself, carried by a ResultError', () => {
    class Unnamed extends BusinessFailure('test.unnamed') {}
    const failure = new Unnamed('left out of the union');

    let thrown: unknown;
    try {
      unreachable(failure as never);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ResultError);
    expect((thrown as ResultError).failure).toBe(failure);
  });

  it('rethrows a carried defect as its cause', () => {
    expect(() => unreachable(new UnknownDefect(boom) as never)).toThrow(boom);
  });
});

describe('toPublicFailure', () => {
  class SamplePublicFailure extends BusinessFailure('sample.public') {
    readonly internalProvider = 'bedrock';

    constructor() {
      super('internal message', {
        userMessage: 'Public message',
        field: 'objectId',
        publicDetails: {
          accessToken: 'secret-value',
          longText: 'x'.repeat(1_000),
          count: 3,
          nested: { deep: true },
        } as unknown as Record<string, PublicDetailValue>,
      });
    }
  }

  class SampleValidationFailed extends BusinessFailure(
    'sample.validation_failed',
  ) {
    constructor(issues: readonly FieldIssue[]) {
      super('input failed validation', { issues });
    }
  }

  it('projects only explicitly public, safe data', () => {
    const publicData = toPublicFailure(new SamplePublicFailure());
    expect(publicData).toEqual({
      message: 'Public message',
      field: 'objectId',
      details: {
        longText: 'x'.repeat(PUBLIC_FAILURE_LIMITS.detailValueLength),
        count: 3,
      },
    });
    expect(JSON.stringify(publicData)).not.toContain('bedrock');
    expect(JSON.stringify(publicData)).not.toContain('secret-value');
    expect(JSON.stringify(publicData)).not.toContain('internal message');
  });

  it('projects validation issues', () => {
    const issues = [
      { path: 'samples.3.name', message: 'required' },
      { path: 'samples.4.name', message: 'too long' },
    ];
    const failure = new SampleValidationFailed(issues);
    expect(failure.issues).toEqual(issues);
    expect(toPublicFailure(failure)).toEqual({
      issues,
    });
  });

  it('projects issues passed directly through BusinessFailureBase options', () => {
    class DirectIssues extends BusinessFailure('sample.direct_issues', {
      userMessage: 'Check your input.',
    }) {}
    const issues = [{ path: 'email', message: 'Invalid email' }];
    const failure = new DirectIssues('bad input', { issues });
    expect(failure.issues).toEqual(issues);
    expect(toPublicFailure(failure)).toEqual({
      message: 'Check your input.',
      issues,
    });
  });

  it('caps explicitly public detail keys', () => {
    const publicDetails = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`k${index}`, index]),
    );
    class Wide extends BusinessFailure('sample.wide') {
      constructor() {
        super('wide', { publicDetails });
      }
    }
    const publicData = toPublicFailure(new Wide());
    expect(Object.keys(publicData?.details ?? {})).toHaveLength(
      PUBLIC_FAILURE_LIMITS.detailKeys,
    );
  });
});

describe('PublicFailureDataSchema', () => {
  it.each<[string, unknown]>([
    ['empty public data', {}],
    ['non-primitive public detail', { details: { a: { b: 1 } } }],
    ['forbidden public detail key', { details: { password: 'x' } }],
    [
      'oversized public detail value',
      {
        details: {
          a: 'x'.repeat(PUBLIC_FAILURE_LIMITS.detailValueLength + 1),
        },
      },
    ],
    ['issues not an array', { issues: { path: 'a', message: 'b' } }],
    ['issue missing message', { issues: [{ path: 'a' }] }],
  ])('rejects %s', (_name, value) => {
    expect(PublicFailureDataSchema.safeParse(value).success).toBe(false);
  });
});

describe('isForbiddenPublicDetailKey', () => {
  it.each([
    'password',
    'accessToken',
    'API_KEY',
    'Authorization',
    'stackTrace',
  ])('flags %s', (key) => {
    expect(isForbiddenPublicDetailKey(key)).toBe(true);
  });

  it.each(['keyHash', 'attempt', 'status'])('allows %s', (key) => {
    expect(isForbiddenPublicDetailKey(key)).toBe(false);
  });
});

class EnvelopeNotFound extends BusinessFailure('sample.not_found') {
  readonly keyHash: string;
  readonly attempts: number;
  readonly cached: boolean;

  constructor(keyHash: string, attempts: number, cached: boolean) {
    super('object not found', {
      errorId: 'err-1',
      userMessage: 'That object no longer exists',
      field: 'objectId',
      publicDetails: { keyHash, attempts, cached },
    });
    this.keyHash = keyHash;
    this.attempts = attempts;
    this.cached = cached;
  }
}

class EnvelopeThrottled extends OperationalFailure('sample.throttled') {
  override readonly source = 'bedrock';
  constructor() {
    super('throttled', {
      retryHint: 'transient',
      retryAfterMs: 1_000,
      providerCode: 'ThrottlingException',
    });
  }
}

const roundTrip = (envelope: FailureEnvelopeV1) =>
  JSON.parse(JSON.stringify(envelope)) as unknown;

describe('encodeFailureEnvelope', () => {
  it('encodes diagnostics and explicitly public data into separate sections', () => {
    const envelope = encodeFailureEnvelope(
      new EnvelopeNotFound('abc', 2, true),
    );
    expect(envelope).toEqual({
      _type: FAILURE_ENVELOPE_TYPE,
      version: 1,
      tag: 'sample.not_found',
      kind: 'business',
      errorId: 'err-1',
      diagnostics: { message: 'object not found', source: 'sample' },
      public: {
        message: 'That object no longer exists',
        field: 'objectId',
        details: { keyHash: 'abc', attempts: 2, cached: true },
      },
    });
  });

  it('keeps source, provider codes and retry metadata internal', () => {
    const envelope = encodeFailureEnvelope(new EnvelopeThrottled());
    expect(envelope).toMatchObject({
      diagnostics: {
        message: 'throttled',
        source: 'bedrock',
        providerCode: 'ThrottlingException',
      },
      retry: { hint: 'transient', afterMs: 1_000 },
    });
    expect(envelope.public).toBeUndefined();
  });

  it('rejects a malformed tag as a programming error', () => {
    class BadTag extends BusinessFailure('BadTag') {}
    expect(() => encodeFailureEnvelope(new BadTag('x'))).toThrow(TypeError);
  });
});

describe('FailureEnvelopeV1Schema', () => {
  const valid = encodeFailureEnvelope(new EnvelopeNotFound('abc', 2, true));

  it('is the reusable source of truth for strict decoding', () => {
    expect(FailureEnvelopeV1Schema.safeParse(roundTrip(valid)).success).toBe(
      true,
    );
    expect(parseFailureEnvelope(roundTrip(valid)).unwrap()).toEqual(valid);
  });

  it.each<[string, unknown]>([
    ['not an object', FAILURE_ENVELOPE_TYPE],
    ['wrong marker', { ...valid, _type: 'other' }],
    ['wrong version', { ...valid, version: 2 }],
    ['unknown field', { ...valid, stack: 'Error: at' }],
    ['bad tag', { ...valid, tag: 'NotATag' }],
    ['bad kind', { ...valid, kind: 'defect' }],
    ['empty errorId', { ...valid, errorId: '' }],
    [
      'oversized source',
      {
        ...valid,
        diagnostics: {
          source: 'x'.repeat(FAILURE_ENVELOPE_LIMITS.sourceLength + 1),
        },
      },
    ],
    [
      'unknown diagnostic field',
      { ...valid, diagnostics: { message: 'x', stack: 'secret' } },
    ],
    ['empty diagnostics', { ...valid, diagnostics: {} }],
    [
      'retry metadata on a business failure',
      { ...valid, retry: { hint: 'transient' } },
    ],
  ])('rejects %s', (_name, value) => {
    expect(parseFailureEnvelope(value).err).toBe(true);
  });

  it('distinguishes unrelated values from malformed marked envelopes', () => {
    const unrelated = parseFailureEnvelope({ _type: 'other' });
    const malformed = parseFailureEnvelope({
      _type: FAILURE_ENVELOPE_TYPE,
      version: 1,
    });
    expect(unrelated.err).toBe(true);
    expect(malformed.err).toBe(true);
    if (unrelated.err) expect(unrelated.val.reason).toBe('not-envelope');
    if (malformed.err) expect(malformed.val.reason).toBe('invalid-envelope');
  });

  it('returns a fresh object, not the input', () => {
    const input = roundTrip(valid);
    expect(parseFailureEnvelope(input).unwrap()).not.toBe(input);
  });
});
