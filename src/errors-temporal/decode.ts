/** @module Decoding of Temporal failures into stable failure data. */

import {
  type FailureDiagnostics,
  type FailureKind,
  type FailureRetry,
  isObj,
  type Obj,
  type PublicFailureData,
  readString,
} from '../shared/errors/index.ts';

import { findFailureEnvelope } from './payload.ts';

import {
  ApplicationFailure,
  CancelledFailure,
  ServerFailure,
  TerminatedFailure,
  TimeoutFailure,
} from '@temporalio/common';

/**
 * A failure read back off the wire. Plain data: across the Temporal boundary
 * only data travels, so workflow code narrows on `tag`, never `instanceof`.
 */
export interface DecodedFailure {
  readonly tag: string;
  readonly kind: FailureKind;
  readonly errorId?: string;
  readonly diagnostics: FailureDiagnostics & { readonly message: string };
  readonly retry?: FailureRetry;
  readonly public?: PublicFailureData;
}

export type DecodedTemporalFailure =
  | { readonly tag: 'Application'; readonly failure: DecodedFailure }
  | { readonly tag: 'Cancelled' }
  | { readonly tag: 'Timeout'; readonly timeoutType: string }
  | { readonly tag: 'Terminated' }
  | { readonly tag: 'Server'; readonly message: string }
  | { readonly tag: 'Unknown'; readonly error: unknown };

/**
 * The tags for the decoded outcomes that carry no `Failure` of their own. Two
 * consumers need them — the workflow sink and a workflow swallow — and a
 * second spelling would give one condition two names across the two
 * dashboards that count it.
 */
export const DEFECT_TAG = 'temporal.defect';
export const TIMEOUT_TAG = 'temporal.timeout';
export const SERVER_FAILURE_TAG = 'temporal.server_failure';

const MAX_DEPTH = 8;

/**
 * The deepest link of the `cause` chain — the real throw site. Temporal wraps
 * an activity's throw in an `ActivityFailure` whose own message and stack
 * point into the SDK, so reading the wrapper would report "Activity task
 * failed" for every unrelated defect.
 */
export function throwSiteOf(err: unknown): unknown {
  let current = err;
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const cause = isObj(current) ? current.cause : undefined;
    if (!isObj(cause)) return current;
    current = cause;
  }
  return current;
}

/** `instanceof` first; the `name` fallback covers instances from another module copy. */
function isTemporalFailure(
  obj: Obj,
  name: string,
  ctor: abstract new (...args: never[]) => Error,
): boolean {
  return obj instanceof ctor || obj.name === name;
}

function messageOf(obj: Obj): string {
  return readString(obj, 'message') ?? '';
}

function decodeApplicationFailure(
  failure: Obj,
  root: unknown,
): DecodedTemporalFailure {
  const parsed = findFailureEnvelope(failure.details);
  if (!parsed.ok) return { tag: 'Unknown', error: root };
  const envelope = parsed.val;
  return {
    tag: 'Application',
    failure: {
      tag: envelope.tag,
      kind: envelope.kind,
      ...(envelope.errorId !== undefined && { errorId: envelope.errorId }),
      diagnostics: { ...envelope.diagnostics, message: messageOf(failure) },
      ...(envelope.retry !== undefined && { retry: envelope.retry }),
      ...(envelope.public !== undefined && { public: envelope.public }),
    },
  };
}

function decodeAt(
  value: unknown,
  root: unknown,
  depth: number,
): DecodedTemporalFailure | undefined {
  if (depth >= MAX_DEPTH || !isObj(value)) return undefined;
  if (isTemporalFailure(value, 'CancelledFailure', CancelledFailure)) {
    return { tag: 'Cancelled' };
  }
  if (isTemporalFailure(value, 'TerminatedFailure', TerminatedFailure)) {
    return { tag: 'Terminated' };
  }
  if (isTemporalFailure(value, 'TimeoutFailure', TimeoutFailure)) {
    return { tag: 'Timeout', timeoutType: String(value.timeoutType) };
  }
  if (isTemporalFailure(value, 'ServerFailure', ServerFailure)) {
    return { tag: 'Server', message: messageOf(value) };
  }
  if (isTemporalFailure(value, 'ApplicationFailure', ApplicationFailure)) {
    return decodeApplicationFailure(value, root);
  }
  // ActivityFailure, ChildWorkflowFailure, WorkflowFailedError and plain
  // wrappers carry the outcome in `cause`.
  return decodeAt(value.cause, root, depth + 1);
}

/**
 * Reads the outcome off a thrown Temporal error with a bounded walk of the
 * cause chain. System outcomes stay explicit so a timeout or cancellation can
 * never masquerade as an application failure; a malformed payload or an
 * unmapped type decodes as `Unknown`, which the sink reports as a defect.
 */
export function decodeFailure(err: unknown): DecodedTemporalFailure {
  return decodeAt(err, err, 0) ?? { tag: 'Unknown', error: err };
}
