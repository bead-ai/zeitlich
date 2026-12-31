/**
 * How a tool call meets the session's sandbox:
 * - `start`: the call needs it. A session whose sandbox starts lazily
 *   (`sandbox: { mode: 'lazy' }`) starts it if none has started. It waits for
 *   the ordered calls before it, so it sees the files they wrote.
 * - `ordered`: the call changes files the sandbox mirrors, so it runs in turn
 *   with the session's other ordered calls and with a lazy start: two writes
 *   to one path would otherwise land in the store and the sandbox in different
 *   orders, and a file written while the sandbox starts would miss both the
 *   copy the start makes and the one the call makes.
 *
 * Any other call runs at once, given a lazy sandbox only if one has started.
 */
export type SandboxUse = 'start' | 'ordered';

// TODO: delete with its deprecatePatch call once the deprecation has been deployed for 7 days.
/** Patch id: a `start` call waits for the ordered calls queued before it. */
export const SANDBOX_START_AFTER_ORDERED =
  'zeitlich-sandbox-start-after-ordered';

export interface SandboxCalls {
  /**
   * Runs a call as its use says, with the lazy sandbox it gets; undefined
   * when it gets none, or the session's sandbox is not lazy. A call with no
   * use is also given a start under way as it began, to wait on if it needs
   * what that start's command makes.
   */
  run<T>(
    use: SandboxUse | undefined,
    call: (
      sandboxId: string | undefined,
      starting?: Promise<string | undefined>,
    ) => Promise<T>,
  ): Promise<T>;
  /** The lazy sandbox started or starting, once it settles; undefined when none. */
  settled(): Promise<string | undefined>;
}

interface SerialQueue {
  <T>(task: () => Promise<T>): Promise<T>;
  /** Settles once the tasks queued so far have; undefined when none is at work. */
  drained(): Promise<unknown> | undefined;
}

/**
 * A queue whose task starts at once when none is at work, as it would without
 * one, so a call that need not wait is not deferred a tick.
 */
function eagerSerialQueue(): SerialQueue {
  let atWork = 0;
  let last: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const result = atWork === 0 ? task() : last.then(task);
    atWork += 1;
    const settled = () => {
      atWork -= 1;
    };
    last = result.then(settled, settled);
    return result;
  };
  return Object.assign(enqueue, {
    drained: () => (atWork === 0 ? undefined : last),
  });
}

/**
 * Orders a session's tool calls around its sandbox. With `start`, the sandbox
 * starts lazily on the first call that needs it; `start` resolves to undefined
 * when it could not be started, and a later call tries again.
 */
export function createSandboxCalls(
  start?: () => Promise<string | undefined>,
): SandboxCalls {
  const inOrder = eagerSerialQueue();
  // One start however many calls arrive together in a turn.
  let starting: Promise<string | undefined> | null = null;
  let startedId: string | undefined;

  const started = async (): Promise<string | undefined> => {
    if (!start) return undefined;
    starting ??= inOrder(start);
    const sandboxId = await starting;
    if (sandboxId === undefined) starting = null;
    else startedId = sandboxId;
    return sandboxId;
  };

  return {
    run(use, call) {
      if (use === 'start') {
        // Waits on the queue without joining it, so a turn's start calls run side by side.
        const before = inOrder.drained();
        // Asks for the start at once, so later calls of the turn see it under way.
        const sandbox = started();
        return before
          ? Promise.all([sandbox, before]).then(([sandboxId]) =>
              call(sandboxId),
            )
          : sandbox.then(call);
      }
      if (use === undefined) {
        return startedId === undefined && starting
          ? call(
              undefined,
              starting.catch(() => undefined),
            )
          : call(startedId);
      }
      // Read before the call is queued: a start asked for after it is queued
      // behind it, and would wait on it.
      const requested = starting;
      // Waits only on a start under way, so with none the call begins at
      // once, before the calls after it in the turn.
      if (!requested || startedId !== undefined) {
        const sandboxId = startedId;
        return inOrder(() => call(sandboxId));
      }
      return inOrder(async () => call(await requested.catch(() => undefined)));
    },
    settled: async () => (starting ? await starting : undefined),
  };
}
