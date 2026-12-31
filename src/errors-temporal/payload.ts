/** @module Temporal transport policy for shared failure envelopes. */

import {
  Err,
  encodeFailureEnvelope,
  type Failure,
  type FailureDiagnostics,
  type FailureEnvelopeParseError,
  type FailureEnvelopeV1,
  type PublicFailureData,
  parseFailureEnvelope,
  type Result,
} from '../shared/errors/index.ts';

export const TEMPORAL_FAILURE_PAYLOAD_LIMITS = {
  serializedBytes: 4_096,
} as const;

export type TemporalFailurePayloadParseError =
  | FailureEnvelopeParseError
  | {
      readonly reason: 'payload-too-large';
      readonly serializedBytes: number;
      readonly limit: number;
    };

const UTF8_ENCODER = new TextEncoder();

function serializedBytes(envelope: FailureEnvelopeV1): number {
  return UTF8_ENCODER.encode(JSON.stringify(envelope)).byteLength;
}

function replacePublicData(
  envelope: FailureEnvelopeV1,
  publicData: PublicFailureData,
): FailureEnvelopeV1 {
  const { public: _public, ...rest } = envelope;
  return Object.keys(publicData).length > 0
    ? { ...rest, public: publicData }
    : rest;
}

function replaceDiagnostics(
  envelope: FailureEnvelopeV1,
  diagnostics: FailureDiagnostics,
): FailureEnvelopeV1 {
  const { diagnostics: _diagnostics, ...rest } = envelope;
  return Object.keys(diagnostics).length > 0 ? { ...rest, diagnostics } : rest;
}

function fitToTemporalSizeCap(envelope: FailureEnvelopeV1): FailureEnvelopeV1 {
  let current = envelope;
  if (
    serializedBytes(current) <= TEMPORAL_FAILURE_PAYLOAD_LIMITS.serializedBytes
  ) {
    return current;
  }

  if (current.public?.details !== undefined) {
    const { details: _details, ...publicData } = current.public;
    current = replacePublicData(current, publicData);
  }

  while (
    serializedBytes(current) >
      TEMPORAL_FAILURE_PAYLOAD_LIMITS.serializedBytes &&
    current.public?.issues !== undefined
  ) {
    const kept = Math.floor(current.public.issues.length / 2);
    const { issues: _issues, ...publicData } = current.public;
    current = replacePublicData(
      current,
      kept > 0
        ? { ...publicData, issues: current.public.issues.slice(0, kept) }
        : publicData,
    );
  }

  if (
    serializedBytes(current) >
      TEMPORAL_FAILURE_PAYLOAD_LIMITS.serializedBytes &&
    current.diagnostics?.message !== undefined
  ) {
    const { message: _message, ...diagnostics } = current.diagnostics;
    current = replaceDiagnostics(current, diagnostics);
  }

  if (
    serializedBytes(current) > TEMPORAL_FAILURE_PAYLOAD_LIMITS.serializedBytes
  ) {
    const {
      diagnostics: _diagnostics,
      public: _public,
      retry: _retry,
      ...core
    } = current;
    current = core;
  }

  return current;
}

/** Encodes a failure and applies Temporal's additional payload-size limit. */
export function buildTemporalFailurePayload(
  failure: Failure,
  errorId?: string,
): FailureEnvelopeV1 {
  return fitToTemporalSizeCap(encodeFailureEnvelope(failure, errorId));
}

/** Parses a shared envelope only when it also satisfies Temporal's size cap. */
export function parseTemporalFailurePayload(
  value: unknown,
): Result<FailureEnvelopeV1, TemporalFailurePayloadParseError> {
  const parsed = parseFailureEnvelope(value);
  if (parsed.err) return parsed;

  const bytes = serializedBytes(parsed.val);
  return bytes <= TEMPORAL_FAILURE_PAYLOAD_LIMITS.serializedBytes
    ? parsed
    : Err({
        reason: 'payload-too-large',
        serializedBytes: bytes,
        limit: TEMPORAL_FAILURE_PAYLOAD_LIMITS.serializedBytes,
      });
}

/** Finds a failure envelope in heterogeneous `ApplicationFailure.details`. */
export function findFailureEnvelope(
  details: unknown,
): Result<FailureEnvelopeV1, TemporalFailurePayloadParseError> {
  if (!Array.isArray(details)) return Err({ reason: 'not-envelope' });
  for (const item of details) {
    const parsed = parseTemporalFailurePayload(item);
    if (parsed.ok || parsed.val.reason !== 'not-envelope') return parsed;
  }
  return Err({ reason: 'not-envelope' });
}
