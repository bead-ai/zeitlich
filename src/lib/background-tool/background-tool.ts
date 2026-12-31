import { handledTemporalFailure } from '../../errors-temporal/index.ts';

import { CancellationScope, condition, log } from '@temporalio/workflow';

export type BackgroundToolStatus = 'running' | 'completed' | 'failed';

/** What a tool handler hands {@link RunInBackground}: the work to finish after the call returns. */
export interface BackgroundToolLaunch {
  /** One line naming the work, shown to the model with the result. */
  description: string;
  /**
   * Runs in a scope of its own, so it outlives the tool batch and is not
   * cancelled with it on rewind. Its text is delivered to the model as is.
   */
  run: () => Promise<string>;
}

/**
 * Starts work that reports back after the tool call has returned, and gives
 * the task id to put in the tool's response. The result reaches the model as
 * a `<background-task-notification>` before its next call; a session whose
 * model has finished waits for it and takes another turn.
 */
export type RunInBackground = (launch: BackgroundToolLaunch) => string;

export interface BackgroundToolTask {
  taskId: string;
  toolName: string;
  description: string;
  startedAt: string;
  status: BackgroundToolStatus;
}

export interface SettledBackgroundToolTask extends BackgroundToolTask {
  status: 'completed' | 'failed';
  settledAt: string;
  /** The completed run's text, or why it failed. */
  result: string;
}

/** One session's background tool work. Lives in the session's closure, never in `AgentState`. */
export interface BackgroundTools {
  launch(
    call: { toolName: string; toolCallId: string },
    launch: BackgroundToolLaunch,
  ): string;
  hasPending(): boolean;
  pendingIds(): string[];
  awaitPending(): Promise<void>;
  hasUnreported(): boolean;
  /** Settled entries not yet delivered, in launch order, marked delivered. */
  takeUnreported(): SettledBackgroundToolTask[];
  /** Requests cancellation; a cancelled task settles as failed. */
  cancel(): void;
}

interface TaskRecord {
  task: BackgroundToolTask;
  settled?: SettledBackgroundToolTask;
  reported: boolean;
}

/**
 * Call from workflow code outside any tool call: the scope every task runs in
 * is made here, so the router cancelling a tool batch on rewind cannot reach
 * it, while a cancelled workflow still does.
 */
export function createBackgroundTools(): BackgroundTools {
  const records = new Map<string, TaskRecord>();
  const scope = new CancellationScope({ cancellable: true });

  const settle = (
    taskId: string,
    status: 'completed' | 'failed',
    result: string,
  ): void => {
    const record = records.get(taskId);
    if (!record || record.settled) return;
    record.task.status = status;
    record.settled = {
      ...record.task,
      status,
      settledAt: new Date().toISOString(),
      result,
    };
  };

  const hasPending = (): boolean => {
    for (const r of records.values()) if (!r.settled) return true;
    return false;
  };

  return {
    launch({ toolName, toolCallId }, { description, run }) {
      // The call id is the provider's and unique per call, so the task id is
      // stable on replay without drawing a random one.
      const taskId = `${toolName}-${toolCallId}`;
      if (records.has(taskId)) return taskId;
      records.set(taskId, {
        task: {
          taskId,
          toolName,
          description,
          startedAt: new Date().toISOString(),
          status: 'running',
        },
        reported: false,
      });
      void scope
        .run(run)
        .then(
          (result) => settle(taskId, 'completed', result),
          (err: unknown) => {
            log.warn('background tool task failed', {
              toolName,
              taskId,
              ...handledTemporalFailure('background_tool.task', err),
            });
            settle(
              taskId,
              'failed',
              err instanceof Error ? err.message : String(err),
            );
          },
        )
        .catch((err: unknown) => {
          // Left unsettled, the task would hang the session-end wait.
          settle(taskId, 'failed', String(err));
        });
      return taskId;
    },

    hasPending,

    pendingIds() {
      const ids: string[] = [];
      for (const [id, r] of records) if (!r.settled) ids.push(id);
      return ids;
    },

    async awaitPending() {
      await condition(() => !hasPending());
    },

    hasUnreported() {
      for (const r of records.values()) {
        if (r.settled && !r.reported) return true;
      }
      return false;
    },

    takeUnreported() {
      const out: SettledBackgroundToolTask[] = [];
      for (const r of records.values()) {
        if (r.settled && !r.reported) {
          r.reported = true;
          out.push({ ...r.settled });
        }
      }
      return out;
    },

    cancel() {
      scope.cancel();
    },
  };
}

const NOTIFICATION_TAG = 'background-task-notification';

/**
 * The result is appended as a human message, so a closing tag inside it
 * followed by instructions would be read with the authority of the user's own
 * turn. Tool output can derive from untrusted content.
 */
function defangWrapperTag(text: string): string {
  return text.replace(
    new RegExp(`<(/?)(${NOTIFICATION_TAG})>`, 'gi'),
    '&lt;$1$2&gt;',
  );
}

export function formatBackgroundToolNotification(
  entries: readonly SettledBackgroundToolTask[],
): string {
  return entries
    .map((entry) =>
      [
        `<${NOTIFICATION_TAG}>`,
        `task: ${entry.taskId}`,
        `tool: ${entry.toolName}`,
        `description: ${defangWrapperTag(entry.description)}`,
        `status: ${entry.status}`,
        `${entry.status === 'failed' ? 'error' : 'result'}:`,
        defangWrapperTag(entry.result),
        `</${NOTIFICATION_TAG}>`,
      ].join('\n'),
    )
    .join('\n\n');
}
