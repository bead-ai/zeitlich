import type {
  ActionLogConfig,
  ActionLogDescribe,
  ActionLogItemConfig,
  ActionLogLifecycleKind,
} from './types.ts';

/** Every kind the harness can record on its own, for `actionLog.kinds`. */
export const ACTION_LOG_LIFECYCLE_KINDS = [
  'session.start',
  'session.end',
  'human.message',
  'turn.start',
  'turn.end',
  'tool.start',
  'tool.end',
  'subagent.start',
  'subagent.end',
] as const satisfies readonly ActionLogLifecycleKind[];

/**
 * Chains a definition's `describe` in front of the session's. The first hook
 * labels first; the second fills what it left blank; a `suppress` from
 * either ends it. Neither call is guarded here — the emitter wraps the
 * composed hook once, so a throw in either half is one warning and one
 * unlabelled entry.
 */
export function composeActionLogDescribe(
  first: ActionLogDescribe | undefined,
  second: ActionLogDescribe | undefined,
): ActionLogDescribe | undefined {
  if (!first) return second;
  if (!second) return first;
  return (draft, ctx) => {
    const own = first(draft, ctx);
    if (own?.suppress) return own;
    const fallback = second(draft, ctx);
    if (fallback?.suppress) return fallback;
    if (!own) return fallback;
    if (!fallback) return own;
    return {
      ...(own.label !== undefined || fallback.label !== undefined
        ? { label: own.label ?? fallback.label }
        : {}),
      ...(own.data !== undefined || fallback.data !== undefined
        ? { data: own.data ?? fallback.data }
        : {}),
    };
  };
}

export interface ActionLogRecording {
  /** Whether `kind` is on for this tool or subagent. */
  enabled: boolean;
  /** The composed hook to run, when any is configured. */
  describe?: ActionLogDescribe;
}

/**
 * Decides whether one harness event is recorded and through which hooks.
 * The session's `kinds` apply to everything; a definition's own `kinds` add
 * to them, and `actionLog: false` takes the definition out of the session's
 * set entirely. Pure, so the router and the subagent handler share one set
 * of rules.
 */
export function resolveActionLogRecording(
  session: ActionLogConfig,
  item: ActionLogItemConfig | undefined,
  kind: ActionLogLifecycleKind,
): ActionLogRecording {
  if (item === false) return { enabled: false };
  const collective = session.kinds?.includes(kind) ?? false;
  if (item === undefined) {
    return {
      enabled: collective,
      ...(session.describe && { describe: session.describe }),
    };
  }
  const describe = composeActionLogDescribe(item.describe, session.describe);
  return {
    enabled: collective || (item.kinds?.includes(kind) ?? false),
    ...(describe && { describe }),
  };
}
