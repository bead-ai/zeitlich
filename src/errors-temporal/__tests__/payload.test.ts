import {
  BusinessFailure,
  encodeFailureEnvelope,
  FAILURE_ENVELOPE_LIMITS,
  FAILURE_ENVELOPE_TYPE,
  type FailureEnvelopeV1,
  type FieldIssue,
  PUBLIC_FAILURE_LIMITS,
} from '../../shared/errors/index.ts';

import {
  buildTemporalFailurePayload,
  findFailureEnvelope,
  parseTemporalFailurePayload,
  TEMPORAL_FAILURE_PAYLOAD_LIMITS,
} from '../payload.ts';

import { describe, expect, it } from 'vitest';

class LargeValidationFailure extends BusinessFailure(
  'sample.validation_failed',
) {
  constructor(fieldIssues: readonly FieldIssue[]) {
    super('m'.repeat(FAILURE_ENVELOPE_LIMITS.diagnosticMessageLength), {
      publicDetails: Object.fromEntries(
        Array.from({ length: PUBLIC_FAILURE_LIMITS.detailKeys }, (_, index) => [
          `detail${index}`,
          'x'.repeat(PUBLIC_FAILURE_LIMITS.detailValueLength),
        ]),
      ),
      issues: fieldIssues,
    });
  }
}

const issues = Array.from(
  { length: PUBLIC_FAILURE_LIMITS.issues },
  (_, index) => ({
    path: `field.${index}`,
    message: 'm'.repeat(PUBLIC_FAILURE_LIMITS.issueMessageLength),
  }),
);

const serializedBytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength;

const roundTrip = (envelope: FailureEnvelopeV1) =>
  JSON.parse(JSON.stringify(envelope)) as unknown;

describe('Temporal failure payload policy', () => {
  it('adds a byte cap by shedding public details and then issues', () => {
    const failure = new LargeValidationFailure(issues);
    const generic = encodeFailureEnvelope(failure);
    expect(serializedBytes(generic)).toBeGreaterThan(
      TEMPORAL_FAILURE_PAYLOAD_LIMITS.serializedBytes,
    );

    const payload = buildTemporalFailurePayload(failure);
    expect(serializedBytes(payload)).toBeLessThanOrEqual(
      TEMPORAL_FAILURE_PAYLOAD_LIMITS.serializedBytes,
    );
    expect(payload.public?.details).toBeUndefined();
    expect(payload.public?.issues?.length).toBeGreaterThan(0);
    expect(parseTemporalFailurePayload(roundTrip(payload)).unwrap()).toEqual(
      payload,
    );
  });

  it('rejects an otherwise valid generic envelope over the Temporal cap', () => {
    const generic = encodeFailureEnvelope(new LargeValidationFailure(issues));
    const parsed = parseTemporalFailurePayload(roundTrip(generic));
    expect(parsed.err).toBe(true);
    if (parsed.err) expect(parsed.val.reason).toBe('payload-too-large');
  });

  it('finds a valid envelope at any details index', () => {
    const payload = buildTemporalFailurePayload(new LargeValidationFailure([]));
    expect(
      findFailureEnvelope([
        'legacy details',
        { some: 'object' },
        roundTrip(payload),
      ]).unwrap(),
    ).toEqual(payload);
  });

  it('distinguishes absence from a malformed marked envelope', () => {
    const undefinedDetails = findFailureEnvelope(undefined);
    const stringDetails = findFailureEnvelope('x');
    const malformed = findFailureEnvelope([
      { _type: FAILURE_ENVELOPE_TYPE, version: 1 },
    ]);
    expect(undefinedDetails.err).toBe(true);
    expect(stringDetails.err).toBe(true);
    expect(malformed.err).toBe(true);
    if (undefinedDetails.err) {
      expect(undefinedDetails.val.reason).toBe('not-envelope');
    }
    if (stringDetails.err) {
      expect(stringDetails.val.reason).toBe('not-envelope');
    }
    if (malformed.err) {
      expect(malformed.val.reason).toBe('invalid-envelope');
    }
  });
});
