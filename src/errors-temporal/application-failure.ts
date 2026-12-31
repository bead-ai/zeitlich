/** @module Conversion of typed failures into Temporal application failures. */

import {
  type Failure,
  isFailure,
  isUnknownDefect,
  type Result,
  stampErrorId,
} from '../shared/errors/index.ts';

import { buildTemporalFailurePayload } from './payload.ts';

import {
  ApplicationFailure,
  ApplicationFailureCategory,
} from '@temporalio/common';

export interface ToApplicationFailureOptions {
  /**
   * `'never'` marks an operation that is not safe to repeat, so the failure is
   * non-retryable whatever the activity policy says. Omit it to leave the
   * policy in charge; only the call site knows whether a repeat is safe.
   */
  readonly retrySafety?: 'never';
}

export const MIN_NEXT_RETRY_DELAY_MS = 1_000;
export const MAX_NEXT_RETRY_DELAY_MS = 120_000;

function clampRetryDelayMs(retryAfterMs: number): number {
  return Math.min(
    MAX_NEXT_RETRY_DELAY_MS,
    Math.max(MIN_NEXT_RETRY_DELAY_MS, Math.round(retryAfterMs)),
  );
}

/**
 * Converts a failure into the `ApplicationFailure` an activity throws. The
 * wire `type` is the tag, and the tag travels again in the V1 payload
 * appended to `details`.
 *
 * Every typed failure is BENIGN: a failure is never a defect, so the SDK's
 * per-attempt "Activity failed" line drops from `warn` to `debug` and only the
 * terminal sink reports the outcome. A defect throws a raw error instead, keeps
 * no category, and so keeps its `warn` breadcrumb.
 *
 * Two things narrow to non-retryable, and they say different things.
 * `retryHint: 'permanent'` is the raiser: the condition will not clear, so a
 * later attempt cannot succeed. `retrySafety: 'never'` is the call site: the
 * operation is unsafe to repeat, which the raiser cannot know. Neither
 * authorizes a retry — the activity policy still decides that.
 *
 * The id is stamped here rather than at the sink that reports the failure: a
 * sink runs after this boundary, so an id minted there never reaches the
 * envelope. Idempotent, so a failure an API sink already stamped keeps that id
 * and the two surfaces name one occurrence.
 */
export function toApplicationFailure(
  failure: Failure,
  options?: ToApplicationFailureOptions,
): ApplicationFailure {
  // A defect keeps its per-attempt breadcrumb and reaches the workflow sink as
  // `Unknown`, exactly as a raw throw does. Wrapping it here would stamp it
  // `BENIGN` and drop that line to DEBUG, and would put `defect.unknown` on the
  // wire.
  if (isUnknownDefect(failure)) throw failure.cause;
  if (!isFailure(failure)) {
    throw new TypeError('toApplicationFailure expects a Failure instance');
  }

  // Threaded rather than read back: a non-extensible failure keeps the id off
  // the object, and the envelope still has to name the occurrence.
  const errorId = stampErrorId(failure);

  const nonRetryable =
    failure.kind === 'business' ||
    options?.retrySafety === 'never' ||
    (failure.kind === 'operational' && failure.retryHint === 'permanent');
  const retryAfterMs =
    failure.kind === 'operational' ? failure.retryAfterMs : undefined;

  return ApplicationFailure.create({
    message: failure.message,
    type: failure.tag,
    nonRetryable,
    category: ApplicationFailureCategory.BENIGN,
    details: [buildTemporalFailurePayload(failure, errorId)],
    ...(!nonRetryable &&
      retryAfterMs !== undefined && {
        nextRetryDelay: clampRetryDelayMs(retryAfterMs),
      }),
  });
}

/**
 * A defect raised inside workflow code, as the failure that ends the run.
 *
 * The SDK fails the workflow *execution* only for a `TemporalFailure`, and
 * fails the workflow *task* for anything else, which Temporal then retries for
 * as long as the run lives. Neither `workflowDefinitionFailureExceptionTypes`
 * nor its worker equivalent is set here, so a bare `Error` in a workflow is an
 * unbounded retry loop rather than a reported defect.
 *
 * No wire type and no envelope, so `decodeFailure` answers `Unknown` and the
 * sink reports a defect; no category, so it keeps its per-attempt breadcrumb.
 * The original error travels as `cause`, which is what `throwSiteOf` reads.
 *
 * Activity and library code needs none of this: throw the `Error`.
 */
export function toApplicationDefect(error: unknown): ApplicationFailure {
  const cause = error instanceof Error ? error : new Error(String(error));
  return ApplicationFailure.create({
    message: cause.message,
    nonRetryable: true,
    cause,
  });
}

/**
 * Activity-boundary tool: returns the value or throws
 * `toApplicationFailure(failure, options)`. Never unwrap inside controllers or
 * services.
 */
export function unwrap<T>(
  result: Result<T, Failure>,
  options?: ToApplicationFailureOptions,
): T {
  if (result.err) throw toApplicationFailure(result.val, options);
  return result.val;
}
