/**
 * The lineage ledger a thread carries in its persisted state: which Temporal
 * executions wrote it, how each opened it, and, for a forked thread, where it
 * was copied from. Written by the session on every state save, so it lives in
 * the archive and outlives the namespace's retention.
 *
 * Execution handles are held only to open them with `client.workflow.getHandle`
 * and to match them against each other whole. Nothing here reads structure
 * into a workflow id: a host picks ids as it likes.
 */

import type { AssistantMessageIds } from '../agent-run.ts';
import type { ThreadMode } from '../lifecycle.ts';
import type { AgentStatus, SessionExitReason } from '../types.ts';

export interface ExecutionHandle {
  workflowId: string;
  runId: string;
}

/**
 * One Temporal execution of one agent, named the same way by every record of
 * a run: the thread's ledger, the sidecar's analysis, the run group, and what
 * `onRunComplete` hands the host.
 */
export interface AgentExecution {
  execution: ExecutionHandle;
  workflowType: string;
  agentName: string;
  /** The execution that started this one as a child, when there is one. */
  parent?: ExecutionHandle;
  /** The top of this execution's tree; absent at the root. */
  root?: ExecutionHandle;
  /**
   * Run id of the execution that opened this one's run group: the work it
   * belongs to, across its children, continuations and forks of its threads.
   * Absent on records written before groups were kept.
   */
  groupRunId?: string;
  /** How this execution joined its group. */
  groupRelation?: GroupRelation;
}

/**
 * - `group-root`: opened the group.
 * - `child`: started by an execution of the group.
 * - `fork`: forked a thread of the group, with no parent of its own.
 * - `continuation`: continued a thread of the group, or the group's own run
 *   after continue-as-new.
 */
export type GroupRelation = 'group-root' | 'child' | 'fork' | 'continuation';

/**
 * The group an execution joins, in order: the group its starter passed down,
 * the group of the thread it forks or continues, the root of its Temporal
 * tree, and otherwise its own. A thread whose writers predate groups stands
 * for its group by its opener's Temporal root, or by the opener itself.
 * `opensGroup` drops the Temporal tree from that order, for a starter that is
 * not in any group.
 */
export function resolveRunGroup({
  execution,
  parent: starter,
  root: treeRoot,
  inheritedGroupRunId,
  opensGroup = false,
  threadMode,
  threadLedger,
}: {
  execution: ExecutionHandle;
  parent?: ExecutionHandle;
  root?: ExecutionHandle;
  inheritedGroupRunId?: string;
  opensGroup?: boolean;
  threadMode: ThreadMode;
  /** The ledger of the thread this execution forks or continues. */
  threadLedger: ThreadLineage | null;
}): { groupRunId: string; groupRelation: GroupRelation } {
  const parent = opensGroup ? undefined : starter;
  const root = opensGroup ? undefined : treeRoot;
  const earlier = threadLedger?.writers.find((writer) =>
    sameExecution(writer.execution, execution),
  );
  if (earlier?.groupRunId && earlier.groupRelation) {
    return {
      groupRunId: earlier.groupRunId,
      groupRelation: earlier.groupRelation,
    };
  }
  const ledger = threadMode === 'new' ? null : threadLedger;
  const grouped = ledger?.writers.find((writer) => writer.groupRunId);
  const opener = ledger ? lineageOpener(ledger) : undefined;
  const fromThread =
    grouped?.groupRunId ?? opener?.root?.runId ?? opener?.execution.runId;
  const groupRunId =
    inheritedGroupRunId ?? fromThread ?? root?.runId ?? execution.runId;
  const groupRelation: GroupRelation =
    groupRunId === execution.runId
      ? 'group-root'
      : parent
        ? 'child'
        : inheritedGroupRunId === undefined && threadMode === 'fork'
          ? 'fork'
          : 'continuation';
  return { groupRunId, groupRelation };
}

export interface ThreadLineageWriter extends AgentExecution {
  /** How this execution opened the thread. */
  mode: ThreadMode;
  /** ISO 8601, workflow time. */
  startedAt: string;
  endedAt?: string;
  exitReason?: SessionExitReason;
  status?: AgentStatus;
  /** Sessions this execution ran on the thread. */
  sessions: number;
  /** The range of this execution's turns in the thread. */
  assistantMessageIds?: AssistantMessageIds;
  /**
   * The fingerprint, in the thread's `requestPrefixes`, of the system prompt
   * and tools its latest committed turn was sent with.
   */
  requestPrefix?: string;
}

export interface ThreadLineageSource {
  threadKey: string;
  threadId: string;
  /** ISO 8601, workflow time. */
  forkedAt: string;
  byExecution: ExecutionHandle;
}

export interface ThreadLineage {
  v: 1;
  /** Only on a thread that began as a copy of another. */
  source?: ThreadLineageSource;
  /** In the order the executions first wrote, oldest first past the bound. */
  writers: ThreadLineageWriter[];
  /** Writers evicted to stay within {@link MAX_LINEAGE_WRITERS}. */
  dropped: number;
}

export const MAX_LINEAGE_WRITERS = 200;

export function emptyLineage(): ThreadLineage {
  return { v: 1, writers: [], dropped: 0 };
}

export function sameExecution(
  left: ExecutionHandle,
  right: ExecutionHandle,
): boolean {
  return left.workflowId === right.workflowId && left.runId === right.runId;
}

export function forkLineage(
  source: ThreadLineageSource,
  writer: ThreadLineageWriter,
): ThreadLineage {
  return { v: 1, source, writers: [writer], dropped: 0 };
}

/**
 * Returns the ledger with `writer` recorded. A writer already present (same
 * execution) is updated in place: its session count grows by the incoming
 * count, its first assistant message id is kept and its last replaced, and the
 * end-of-run fields take the incoming values. A new writer goes last; the
 * oldest is dropped past the bound. The input is not mutated.
 */
export function upsertLineageWriter(
  ledger: ThreadLineage,
  writer: ThreadLineageWriter,
): ThreadLineage {
  const index = ledger.writers.findIndex((candidate) =>
    sameExecution(candidate.execution, writer.execution),
  );
  if (index === -1) {
    const writers = [...ledger.writers, writer];
    const overflow = Math.max(0, writers.length - MAX_LINEAGE_WRITERS);
    return {
      ...ledger,
      writers: writers.slice(overflow),
      dropped: ledger.dropped + overflow,
    };
  }
  const existing = ledger.writers[index];
  const assistantMessageIds =
    existing.assistantMessageIds || writer.assistantMessageIds
      ? {
          first:
            existing.assistantMessageIds?.first ??
            (writer.assistantMessageIds as AssistantMessageIds).first,
          last:
            writer.assistantMessageIds?.last ??
            (existing.assistantMessageIds as AssistantMessageIds).last,
        }
      : undefined;
  const merged: ThreadLineageWriter = {
    ...existing,
    sessions: existing.sessions + writer.sessions,
    ...(assistantMessageIds && { assistantMessageIds }),
    ...(writer.endedAt !== undefined && { endedAt: writer.endedAt }),
    ...(writer.exitReason !== undefined && { exitReason: writer.exitReason }),
    ...(writer.status !== undefined && { status: writer.status }),
    ...(writer.requestPrefix !== undefined && {
      requestPrefix: writer.requestPrefix,
    }),
  };
  return {
    ...ledger,
    writers: ledger.writers.map((entry, at) => (at === index ? merged : entry)),
  };
}

/**
 * Patches the writer for `execution` without touching its counters. The id
 * range widens rather than moves: the first id already recorded stays, so a
 * later session of the same execution extends its work instead of replacing it.
 */
export function updateLineageWriter(
  ledger: ThreadLineage,
  execution: ExecutionHandle,
  patch: Partial<
    Pick<
      ThreadLineageWriter,
      | 'endedAt'
      | 'exitReason'
      | 'status'
      | 'assistantMessageIds'
      | 'requestPrefix'
    >
  >,
): ThreadLineage {
  return {
    ...ledger,
    writers: ledger.writers.map((writer) => {
      if (!sameExecution(writer.execution, execution)) return writer;
      const { assistantMessageIds, ...rest } = patch;
      return {
        ...writer,
        ...rest,
        ...(assistantMessageIds && {
          assistantMessageIds: {
            first:
              writer.assistantMessageIds?.first ?? assistantMessageIds.first,
            last: assistantMessageIds.last,
          },
        }),
      };
    }),
  };
}

/**
 * Sets the writer's id range to exactly `assistantMessageIds`, or removes it:
 * for a turn discarded after it closed the recorded range, which
 * {@link updateLineageWriter} cannot shrink.
 */
export function setLineageWriterRange(
  ledger: ThreadLineage,
  execution: ExecutionHandle,
  assistantMessageIds: AssistantMessageIds | undefined,
): ThreadLineage {
  return {
    ...ledger,
    writers: ledger.writers.map((writer) => {
      if (!sameExecution(writer.execution, execution)) return writer;
      const { assistantMessageIds: recorded, ...rest } = writer;
      return assistantMessageIds ? { ...rest, assistantMessageIds } : rest;
    }),
  };
}

/**
 * The ledger to save when the thread already holds one: every writer of
 * both, by execution, in the order they first wrote. A writer in both takes
 * the incoming copy, which is the one that was patched last. A subagent that
 * continues its parent's thread records itself while the parent is waiting,
 * and the parent's own save would otherwise write that entry away.
 */
export function mergeLineage(
  stored: ThreadLineage,
  incoming: ThreadLineage,
): ThreadLineage {
  const writers = [...stored.writers];
  for (const writer of incoming.writers) {
    const index = writers.findIndex((existing) =>
      sameExecution(existing.execution, writer.execution),
    );
    if (index === -1) writers.push(writer);
    else writers[index] = writer;
  }
  writers.sort((left, right) => left.startedAt.localeCompare(right.startedAt));
  const kept = writers.slice(Math.max(0, writers.length - MAX_LINEAGE_WRITERS));
  // A writer one side dropped and the other still holds comes back into the
  // union and is trimmed again, so the drops are counted from the totals
  // each side knew of, not added up.
  const total = Math.max(
    stored.writers.length + stored.dropped,
    incoming.writers.length + incoming.dropped,
    writers.length + Math.min(stored.dropped, incoming.dropped),
  );
  return {
    v: 1,
    ...((incoming.source ?? stored.source)
      ? { source: incoming.source ?? stored.source }
      : {}),
    writers: kept,
    dropped: total - kept.length,
  };
}

/**
 * Whether two ledgers describe the same thread's history: both unforked, or
 * forked from the same thread at the same time. A fork's copied state carries
 * its source's ledger until the fork's first save, which must replace it.
 */
export function sameLineage(
  left: ThreadLineage,
  right: ThreadLineage,
): boolean {
  if (!left.source || !right.source) return !left.source && !right.source;
  return (
    left.source.threadKey === right.source.threadKey &&
    left.source.threadId === right.source.threadId &&
    left.source.forkedAt === right.source.forkedAt &&
    sameExecution(left.source.byExecution, right.source.byExecution)
  );
}

/**
 * The assistant message a fork's turns count from: the first one any of its
 * writers recorded, since what comes before it is the source's copied turns.
 * A writer that stopped before its first reply recorded none, so the next one
 * that replied stands in. `undefined` for a thread that is not a fork, whose
 * turns count from its start. The sidecar, the inspection tools and readers
 * all number turns from here.
 */
export function forkTurnsFrom(
  ledger:
    | {
        source?: unknown;
        writers: readonly { assistantMessageIds?: { first: string } }[];
      }
    | undefined,
): string | undefined {
  if (!ledger?.source) return undefined;
  return ledger.writers.find((writer) => writer.assistantMessageIds)
    ?.assistantMessageIds?.first;
}

/** The writer that opened the thread, when the ledger still holds it. */
export function lineageOpener(
  ledger: ThreadLineage,
): ThreadLineageWriter | undefined {
  return ledger.dropped === 0 ? ledger.writers[0] : undefined;
}
