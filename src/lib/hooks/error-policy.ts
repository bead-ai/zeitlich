import { isCancellation } from '../../runtime/workflow.ts';

/**
 * What a session does when one of its hooks throws: `fail` the run (the
 * default), `ignore` the hook and carry on, or `block` the action the hook
 * guards. Only `onPreToolUse` guards an action, so `block` skips that tool
 * call; on any other hook it fails like `fail`.
 */
export type HookErrorDecision = 'fail' | 'ignore' | 'block';

export type HookErrorPolicy = (
  error: unknown,
  context: { hook: string },
) => HookErrorDecision;

/**
 * Wraps every hook in `hooks` so a throw is decided by `policy`. Cancellation
 * is never the hook's error, so it always propagates.
 */
export function applyHookErrorPolicy<THooks extends object>(
  hooks: THooks,
  policy: HookErrorPolicy,
  onIgnored: (error: unknown, hook: string) => void,
): THooks {
  const guarded: Record<string, unknown> = {};
  for (const [hook, fn] of Object.entries(hooks)) {
    if (typeof fn !== 'function') {
      guarded[hook] = fn;
      continue;
    }
    guarded[hook] = async (...args: unknown[]) => {
      try {
        return await fn(...args);
      } catch (error) {
        if (isCancellation(error)) throw error;
        const decision = policy(error, { hook });
        if (decision === 'ignore') {
          onIgnored(error, hook);
          return undefined;
        }
        if (decision === 'block' && hook === 'onPreToolUse') {
          return {
            skip: true,
            reason: `Blocked: the onPreToolUse hook failed (${
              error instanceof Error ? error.message : String(error)
            }).`,
          };
        }
        throw error;
      }
    };
  }
  return guarded as THooks;
}
