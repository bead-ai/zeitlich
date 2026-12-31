import type { JsonValue } from '../state/types.ts';
import type { AgentStatus, SessionExitReason } from '../types.ts';

import { condition } from '@temporalio/workflow';

export type BackgroundSubagentStatus = 'running' | 'completed' | 'failed';

/**
 * Serializable view of one background launch. The child workflow handle is
 * deliberately absent — handles are not JSON, so the handle stays in the
 * registry's closure and only this shape is logged or relayed.
 */
export interface BackgroundSubagentTask {
  /** Also the child's workflow id, so one id spans model, logs and Temporal UI. */
  taskId: string;
  agentName: string;
  childWorkflowId: string;
  description: string;
  startedAt: string;
  status: BackgroundSubagentStatus;
}

export interface SettledBackgroundSubagent extends BackgroundSubagentTask {
  status: 'completed' | 'failed';
  settledAt: string;
  /** Already shaped by `settleChild`, so it carries the thread-id suffix where continuation applies. */
  toolResponse?: JsonValue;
  error?: string;
  data: unknown;
  metadata?: Record<string, unknown>;
  agentStatus?: AgentStatus;
  exitReason?: SessionExitReason;
  /** An explicit wait still returns a reported entry, flagged; an id-less wait skips it. */
  previouslyReported: boolean;
}

type BackgroundSettlement =
  | {
      kind: 'completed' | 'failed';
      toolResponse: JsonValue;
      data: unknown;
      metadata?: Record<string, unknown>;
      agentStatus?: AgentStatus;
      exitReason?: SessionExitReason;
    }
  | { kind: 'failed'; error: Error; fallbackContent?: JsonValue };

interface BackgroundTakeResult {
  found: SettledBackgroundSubagent[];
  unknown: string[];
}

/**
 * Tracks one session's background subagent launches. Lives in
 * `createSubagentHandler`'s closure, never in `AgentState`.
 */
export interface BackgroundSubagentRegistry {
  register(task: BackgroundSubagentTask): void;
  settle(taskId: string, outcome: BackgroundSettlement): void;
  hasPending(): boolean;
  pendingIds(): string[];
  /** Every id this registry knows, settled or not. */
  knownIds(): string[];
  /** Resolves once every given id is settled; unknown ids are not waited on. */
  awaitSettled(taskIds: readonly string[]): Promise<void>;
  awaitPending(): Promise<void>;
  hasUnreported(): boolean;
  /** Settled-but-unreported entries, marked reported. */
  takeUnreported(): SettledBackgroundSubagent[];
  /** Settled entries for these ids (reported or not), marked reported. */
  take(taskIds: readonly string[]): BackgroundTakeResult;
  /** In launch order. */
  list(): BackgroundSubagentTask[];
}

interface TaskRecord {
  task: BackgroundSubagentTask;
  settled?: SettledBackgroundSubagent;
}

export function createBackgroundSubagentRegistry(): BackgroundSubagentRegistry {
  // Insertion order is the launch order `list()` and notifications report in.
  const records = new Map<string, TaskRecord>();

  const isSettled = (taskId: string): boolean =>
    records.get(taskId)?.settled !== undefined;

  const markReported = (
    entry: SettledBackgroundSubagent,
  ): SettledBackgroundSubagent => {
    // Snapshot before flipping, so the first reader sees `false` and later ones `true`.
    const snapshot = { ...entry };
    entry.previouslyReported = true;
    return snapshot;
  };

  return {
    register(task) {
      records.set(task.taskId, { task });
    },

    settle(taskId, outcome) {
      const record = records.get(taskId);
      // Idempotent: the first settlement wins, so the handler's last-resort
      // catch cannot overwrite a real outcome.
      if (!record || record.settled) return;

      const base = {
        ...record.task,
        settledAt: new Date().toISOString(),
        previouslyReported: false,
      };

      record.settled = !('error' in outcome)
        ? {
            ...base,
            status: outcome.kind,
            toolResponse: outcome.toolResponse,
            data: outcome.data,
            ...(outcome.metadata && { metadata: outcome.metadata }),
            ...(outcome.agentStatus && { agentStatus: outcome.agentStatus }),
            ...(outcome.exitReason && { exitReason: outcome.exitReason }),
          }
        : {
            ...base,
            status: 'failed',
            error: outcome.error.message,
            data: null,
            ...(outcome.fallbackContent !== undefined && {
              toolResponse: outcome.fallbackContent,
            }),
          };
      record.task.status = record.settled.status;
    },

    hasPending() {
      for (const r of records.values()) if (!r.settled) return true;
      return false;
    },

    pendingIds() {
      const ids: string[] = [];
      for (const [id, r] of records) if (!r.settled) ids.push(id);
      return ids;
    },

    knownIds() {
      return [...records.keys()];
    },

    async awaitSettled(taskIds) {
      // `condition`, not `Promise.all`: a wait inside a tool batch has to be
      // cancellable with the batch scope on rewind.
      const tracked = taskIds.filter((id) => records.has(id));
      if (tracked.length === 0) return;
      await condition(() => tracked.every(isSettled));
    },

    async awaitPending() {
      await condition(() => {
        for (const r of records.values()) if (!r.settled) return false;
        return true;
      });
    },

    hasUnreported() {
      for (const r of records.values()) {
        if (r.settled && !r.settled.previouslyReported) return true;
      }
      return false;
    },

    takeUnreported() {
      const out: SettledBackgroundSubagent[] = [];
      for (const r of records.values()) {
        if (r.settled && !r.settled.previouslyReported) {
          out.push(markReported(r.settled));
        }
      }
      return out;
    },

    take(taskIds) {
      const found: SettledBackgroundSubagent[] = [];
      const unknown: string[] = [];
      for (const id of taskIds) {
        const record = records.get(id);
        if (!record) {
          unknown.push(id);
          continue;
        }
        // Callers await these ids first, so an unsettled record means the wait
        // was cancelled.
        if (record.settled) found.push(markReported(record.settled));
      }
      return { found, unknown };
    },

    list() {
      return [...records.values()].map((r) => ({ ...r.task }));
    },
  };
}

/**
 * Defangs the wrapper tags inside child-provided text.
 *
 * A notification is appended as a human message, so a child that emitted a
 * closing tag followed by instructions would break out of the data framing
 * and have the rest read with the authority of the user's own turn. The
 * child's output is model-generated and may itself derive from untrusted
 * content, so it is never inserted verbatim.
 */
function defangWrapperTags(text: string): string {
  return text.replace(
    /<(\/?)(subagent-notification|subagent-result)>/gi,
    '&lt;$1$2&gt;',
  );
}

function renderResult(entry: SettledBackgroundSubagent): string {
  if (entry.toolResponse !== undefined) {
    const text =
      typeof entry.toolResponse === 'string'
        ? entry.toolResponse
        : JSON.stringify(entry.toolResponse);
    return defangWrapperTags(text);
  }
  return defangWrapperTags(entry.error ?? 'No response');
}

function renderEntry(entry: SettledBackgroundSubagent): string {
  const lines = [
    `task: ${entry.taskId}`,
    `agent: ${entry.agentName}`,
    `description: ${defangWrapperTags(entry.description)}`,
    `status: ${entry.status}`,
  ];
  if (entry.agentStatus) lines.push(`agent status: ${entry.agentStatus}`);
  if (entry.exitReason) lines.push(`exit reason: ${entry.exitReason}`);
  if (entry.status === 'failed') {
    if (entry.error !== undefined)
      lines.push(`error: ${defangWrapperTags(entry.error)}`);
    if (entry.toolResponse !== undefined) {
      lines.push(`result:\n${renderResult(entry)}`);
    }
  } else {
    lines.push(`result:\n${renderResult(entry)}`);
  }
  return lines.join('\n');
}

/**
 * Default content for the message injected when background subagents finish
 * between turns. Tagged rather than free prose so the model reads it as
 * delivered data, not a new instruction from the user.
 */
export function formatSubagentNotification(
  entries: readonly SettledBackgroundSubagent[],
): string {
  return entries
    .map(
      (e) =>
        `<subagent-notification>\n${renderEntry(e)}\n</subagent-notification>`,
    )
    .join('\n\n');
}

export function formatSubagentWaitResponse(result: {
  found: readonly SettledBackgroundSubagent[];
  unknown: readonly string[];
  knownIds: readonly string[];
}): string {
  const blocks: string[] = [];
  for (const entry of result.found) {
    const marker = entry.previouslyReported
      ? '\n(already reported in an earlier notification or wait)'
      : '';
    blocks.push(
      `<subagent-result>\n${renderEntry(entry)}${marker}\n</subagent-result>`,
    );
  }
  for (const id of result.unknown) {
    blocks.push(
      `<subagent-result>\ntask: ${id}\nstatus: unknown\nerror: No background subagent was launched with this task id. Known task ids: ${
        result.knownIds.length > 0 ? result.knownIds.join(', ') : '(none)'
      }\n</subagent-result>`,
    );
  }
  return blocks.join('\n\n');
}

export interface SubagentWaitArgs {
  taskIds?: string[];
}
