/** @module The carrier a defect travels in between a wrap point and a boundary tool. */

import { type Failure, OperationalFailure } from './failure.ts';

export const UNKNOWN_DEFECT_TAG = 'defect.unknown';

/**
 * A throw the code could not classify, held in the `Err` channel so that a
 * service or a controller method never throws.
 *
 * It is operational because a caller cannot tell the difference: a bug we
 * cannot classify and a provider outcome we cannot classify are handled the
 * same way, and a raw throw is retryable under the activity policy today.
 *
 * It is a carrier, not a report. Every boundary tool throws `cause` again
 * before it does anything else, so a terminal sink receives the original error
 * with its own stack and `defect.unknown` reaches no log, metric, envelope or
 * payload.
 */
export class UnknownDefect extends OperationalFailure(UNKNOWN_DEFECT_TAG) {
  /** `cause` is the caught value and is always set, typed `unknown` because a throw need not be an `Error`. */
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export function isUnknownDefect(failure: Failure): failure is UnknownDefect {
  return failure instanceof UnknownDefect;
}
