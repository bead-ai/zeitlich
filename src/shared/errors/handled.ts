/**
 * @module The log context of a failure the code swallows on purpose.
 *
 * The run succeeds, so no sink reports it and the `warn` line at the swallow
 * site is its only record.
 *
 * `site` names the swallow and no sink sets it, so it is both how the whole
 * population is matched and how one site's step change is spotted against the
 * rest.
 *
 * Most callers reach this through `logger.swallowed`, which requires both
 * properties. It stays exported for workflow code, whose logger is Temporal's.
 */

import { truncateString } from '../string.ts';
import { isUnknownDefect } from './defect.ts';
import type { Failure, FailureKind } from './failure.ts';

/** A cause message is diagnostic text, not a payload. Keep a prefix an operator can search. */
const CAUSE_MESSAGE_MAX_CHARS = 500;

/** `<module>.<what was skipped>`: one stable literal per swallow site, shaped like a tag. */
export type HandledFailureSite = `${string}.${string}`;

export interface HandledFailureContext {
  readonly site: HandledFailureSite;
  readonly failure: FailureLogAttributes;
}

/**
 * The non-reserved twin of the log fields `error.{kind,message,stack}`, which only a
 * sink reporting a defect may set. Every sink builds this too, so one query
 * reads the message whether the failure was reported or swallowed.
 */
export interface FailureLogAttributes {
  readonly tag: string;
  readonly kind: FailureKind | 'defect';
  readonly message: string;
  /**
   * Message of `failure.cause`, when it has one. A string: the `Error` itself
   * JSON-serialises to `{}`.
   */
  readonly causeMessage?: string;
}

/**
 * What `logger.swallowed()` puts in the log, and what workflow code spreads
 * into `log.warn` for itself — Temporal's workflow logger is not ours, so it
 * cannot reach the method. Projects rather than passing the failure itself,
 * which drags in `cause` — an `Error` the logger does not strip and JSON
 * serialises to `{}`. The cause's message is kept as `failure.causeMessage`.
 */
export function handledFailure(
  site: HandledFailureSite,
  failure: Failure,
): HandledFailureContext {
  // You may only swallow a failure, never a defect. A defect has no site to
  // group under and no sink would ever see it, so the throw goes back out.
  if (isUnknownDefect(failure)) throw failure.cause;
  const causeMessage = causeMessageOf(failure.cause);
  return {
    site,
    failure: {
      tag: failure.tag,
      kind: failure.kind,
      message: failure.message,
      ...(causeMessage !== undefined && { causeMessage }),
    },
  };
}

function causeMessageOf(cause: unknown): string | undefined {
  const raw =
    cause instanceof Error
      ? cause.message.trim() || cause.name
      : typeof cause === 'string'
        ? cause.trim()
        : undefined;
  if (!raw) return undefined;
  return truncateString(raw, CAUSE_MESSAGE_MAX_CHARS);
}
