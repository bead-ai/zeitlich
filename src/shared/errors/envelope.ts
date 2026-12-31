/** @module Boundary-neutral encoding and decoding of typed failures. */

import { isObj, readString } from '../obj.ts';
import { readNonEmptyString, truncateString } from '../string.ts';
import { isUnknownDefect } from './defect.ts';
import { type Failure, sourceOf, TAG_PATTERN } from './failure.ts';
import { PublicFailureDataSchema, toPublicFailure } from './public.ts';
import { Err, Ok, type Result } from './result.ts';

import { z } from 'zod';

export const FAILURE_ENVELOPE_TYPE = 'zeitlich.failure';

export const FAILURE_ENVELOPE_LIMITS = {
  tagLength: 96,
  diagnosticMessageLength: 2_048,
  sourceLength: 64,
  providerCodeLength: 128,
  errorIdLength: 64,
} as const;

const FailureDiagnosticsSchema = z
  .strictObject({
    message: z
      .string()
      .max(FAILURE_ENVELOPE_LIMITS.diagnosticMessageLength)
      .optional(),
    source: z
      .string()
      .min(1)
      .max(FAILURE_ENVELOPE_LIMITS.sourceLength)
      .optional(),
    providerCode: z
      .string()
      .min(1)
      .max(FAILURE_ENVELOPE_LIMITS.providerCodeLength)
      .optional(),
  })
  .refine((diagnostics) => Object.keys(diagnostics).length > 0);

const FailureRetrySchema = z
  .strictObject({
    hint: z.enum(['transient', 'permanent']).optional(),
    afterMs: z.number().finite().nonnegative().optional(),
  })
  .refine((retry) => retry.hint !== undefined || retry.afterMs !== undefined);

export const FailureEnvelopeV1Schema = z
  .strictObject({
    _type: z.literal(FAILURE_ENVELOPE_TYPE),
    version: z.literal(1),
    tag: z.string().max(FAILURE_ENVELOPE_LIMITS.tagLength).regex(TAG_PATTERN),
    kind: z.enum(['business', 'operational']),
    errorId: z
      .string()
      .min(1)
      .max(FAILURE_ENVELOPE_LIMITS.errorIdLength)
      .optional(),
    diagnostics: FailureDiagnosticsSchema.optional(),
    retry: FailureRetrySchema.optional(),
    public: PublicFailureDataSchema.optional(),
  })
  .superRefine((envelope, context) => {
    if (envelope.kind === 'business' && envelope.retry !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['retry'],
        message: 'Business failures cannot carry retry metadata',
      });
    }
  });

export type FailureDiagnostics = z.output<typeof FailureDiagnosticsSchema>;
export type FailureRetry = z.output<typeof FailureRetrySchema>;
export type FailureEnvelopeV1 = z.output<typeof FailureEnvelopeV1Schema>;
export type FailureEnvelopeParseError =
  | { readonly reason: 'not-envelope' }
  | {
      readonly reason: 'invalid-envelope';
      readonly error: z.ZodError;
    };

function diagnosticsOf(failure: Failure): FailureDiagnostics {
  const source = readNonEmptyString(
    sourceOf(failure),
    FAILURE_ENVELOPE_LIMITS.sourceLength,
  );
  const providerCode =
    failure.kind === 'operational'
      ? readNonEmptyString(
          failure.providerCode,
          FAILURE_ENVELOPE_LIMITS.providerCodeLength,
        )
      : undefined;
  return {
    message: truncateString(
      failure.message,
      FAILURE_ENVELOPE_LIMITS.diagnosticMessageLength,
    ),
    ...(source !== undefined && { source }),
    ...(providerCode !== undefined && { providerCode }),
  };
}

function retryOf(failure: Failure): FailureRetry | undefined {
  if (failure.kind !== 'operational') return undefined;
  const afterMs =
    failure.retryAfterMs !== undefined &&
    Number.isFinite(failure.retryAfterMs) &&
    failure.retryAfterMs >= 0
      ? failure.retryAfterMs
      : undefined;
  if (failure.retryHint === undefined && afterMs === undefined)
    return undefined;
  return {
    ...(failure.retryHint !== undefined && { hint: failure.retryHint }),
    ...(afterMs !== undefined && { afterMs }),
  };
}

/**
 * Encodes a failure into the shared boundary envelope. The conversion is
 * intentionally one-way: causes are dropped and public data is opt-in.
 *
 * `errorId` overrides what the failure carries, for the boundary that stamped
 * one it could not attach: `stampErrorId` returns an id for a non-extensible
 * failure without setting it, and the envelope still has to carry that id or
 * the occurrence is nameless on the wire.
 */
export function encodeFailureEnvelope(
  failure: Failure,
  errorIdOverride?: string,
): FailureEnvelopeV1 {
  // The one place a tag reaches the wire. `toApplicationFailure` throws a
  // carrier's cause before it gets here, and this keeps that true for any
  // other caller of the encoder.
  if (isUnknownDefect(failure)) throw failure.cause;
  if (
    !TAG_PATTERN.test(failure.tag) ||
    failure.tag.length > FAILURE_ENVELOPE_LIMITS.tagLength
  ) {
    throw new TypeError(`Invalid failure tag "${failure.tag}"`);
  }
  const errorId = readNonEmptyString(
    errorIdOverride ?? failure.errorId,
    FAILURE_ENVELOPE_LIMITS.errorIdLength,
  );
  const retry = retryOf(failure);
  const publicData = toPublicFailure(failure);
  return FailureEnvelopeV1Schema.parse({
    _type: FAILURE_ENVELOPE_TYPE,
    version: 1,
    tag: failure.tag,
    kind: failure.kind,
    ...(errorId !== undefined && { errorId }),
    diagnostics: diagnosticsOf(failure),
    ...(retry !== undefined && { retry }),
    ...(publicData !== undefined && { public: publicData }),
  });
}

/** Strict decoder which distinguishes unrelated values from malformed envelopes. */
export function parseFailureEnvelope(
  value: unknown,
): Result<FailureEnvelopeV1, FailureEnvelopeParseError> {
  if (!isObj(value) || readString(value, '_type') !== FAILURE_ENVELOPE_TYPE) {
    return Err({ reason: 'not-envelope' });
  }
  const result = FailureEnvelopeV1Schema.safeParse(value);
  return result.success
    ? Ok(result.data)
    : Err({ reason: 'invalid-envelope', error: result.error });
}
