/** @module The `details` field the former non-terminal sinks logged. */

import type { Failure } from './failure.ts';

function rootCauseMessage(error: unknown): string | undefined {
  let current: unknown = error;
  let message: string | undefined;
  for (let depth = 0; current instanceof Error && depth < 20; depth++) {
    message = current.message;
    current = (current as { cause?: unknown }).cause;
  }
  return message;
}

/** What the legacy `details` log field carried: a variant's `detail`, else its cause's deepest message. */
export function legacyDetailOf(failure: Failure): string | undefined {
  const detail = (failure as { readonly detail?: unknown }).detail;
  return typeof detail === 'string' ? detail : rootCauseMessage(failure.cause);
}
