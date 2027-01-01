import { handledTemporalFailure } from '../../errors-temporal/index.ts';
import { log } from '../../runtime/workflow.ts';

import { resolveActionLogRecording } from './resolve.ts';
import type {
  ActionLogConfig,
  ActionLogDescribe,
  ActionLogDraft,
  ActionLogEmit,
  ActionLogEntry,
} from './types.ts';

/**
 * Builds the one function every emission site in the session, router and
 * subagent handler calls. Checks whether the kind is on for the item,
 * applies the resolved `describe` chain (label, data, suppress) and hands
 * the draft to the store.
 *
 * `describe` runs on the hot path before every tool call, so it is called
 * synchronously and guarded: a throw is logged and the draft is recorded
 * unlabelled rather than failing the workflow task.
 */
export function createActionLogEmitter({
  session,
  record,
}: {
  session: ActionLogConfig;
  record: (draft: ActionLogDraft) => ActionLogEntry | undefined;
}): ActionLogEmit {
  return (draft, ctx, item) => {
    // Notes never travel through here, but the draft type allows them.
    if (draft.kind === 'note') return record(draft);

    const { enabled, describe } = resolveActionLogRecording(
      session,
      item,
      draft.kind,
    );
    if (!enabled) return undefined;
    if (!describe) return record(draft);

    let described: ReturnType<ActionLogDescribe>;
    try {
      described = describe(draft, ctx);
    } catch (err) {
      log.warn('action log describe hook failed', {
        kind: draft.kind,
        ...handledTemporalFailure('action_log.describe', err),
      });
      return record(draft);
    }

    if (!described) return record(draft);
    if (described.suppress) return undefined;
    return record({
      ...draft,
      ...(described.label !== undefined && { label: described.label }),
      ...(described.data !== undefined && { data: described.data }),
    });
  };
}
