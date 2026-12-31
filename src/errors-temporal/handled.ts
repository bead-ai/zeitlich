/**
 * @module The log context of a thrown Temporal outcome a workflow swallows on
 * purpose — what workflow code spreads where other code calls
 * `logger.swallowed`.
 *
 * A workflow that tolerates a failed activity or child never holds a
 * `Failure`: an activity failure only ever arrives as a throw. But
 * `decodeFailure` runs in the sandbox and reads the tag back off the wire, so
 * five of its six outcomes still carry the `{ tag, kind, message }` a swallow
 * is grouped by.
 *
 * The two that do not are `Cancelled` and `Terminated` — not failures at all,
 * but decisions made elsewhere. They keep the site and log the bare message,
 * the same shape the cleanup exception uses.
 */

import type {
  HandledFailureContext,
  HandledFailureSite,
} from '../shared/errors/index.ts';

import {
  DEFECT_TAG,
  decodeFailure,
  SERVER_FAILURE_TAG,
  TIMEOUT_TAG,
  throwSiteOf,
} from './decode.ts';

/**
 * A swallow the decoded outcome gives no tag for. The site still groups it, so
 * the per-site trend covers it and its absence from the tag panels is the
 * signal.
 */
export interface UntaggedTemporalSwallow {
  readonly site: HandledFailureSite;
  readonly failure: { readonly message: string };
}

/**
 * The message of the real throw, not of Temporal's wrapper: an `ActivityFailure`
 * reads "Activity task failed", which would make every swallowed defect
 * indistinguishable on the board.
 */
function messageOf(err: unknown): string {
  const thrown = throwSiteOf(err);
  return thrown instanceof Error ? thrown.message : String(thrown);
}

/**
 * Spread into the `warn` log at a workflow swallow site. Cancellation is not
 * an error, so rethrow it above this call rather than letting it reach the
 * log.
 */
export function handledTemporalFailure(
  site: HandledFailureSite,
  err: unknown,
): HandledFailureContext | UntaggedTemporalSwallow {
  const decoded = decodeFailure(err);
  switch (decoded.tag) {
    case 'Application':
      return {
        site,
        failure: {
          tag: decoded.failure.tag,
          kind: decoded.failure.kind,
          message: decoded.failure.diagnostics.message,
        },
      };
    case 'Timeout':
      return {
        site,
        failure: {
          tag: TIMEOUT_TAG,
          kind: 'operational',
          message: `timed out (${decoded.timeoutType})`,
        },
      };
    case 'Server':
      return {
        site,
        failure: {
          tag: SERVER_FAILURE_TAG,
          kind: 'operational',
          message: decoded.message,
        },
      };
    // A defect a swallow kept. `kind` names it so the board can find the site
    // and §5 can be applied to it, rather than it hiding among the failures.
    case 'Unknown':
      return {
        site,
        failure: {
          tag: DEFECT_TAG,
          kind: 'defect',
          message: messageOf(err),
        },
      };
    case 'Cancelled':
    case 'Terminated':
      return { site, failure: { message: messageOf(err) } };
  }
}
