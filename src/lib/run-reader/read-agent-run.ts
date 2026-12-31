import type { ActionLogEntry, ActionLogPage } from '../action-log/types.ts';
import type { ColdThreadStore, ThreadSnapshot } from '../thread/cold-store.ts';
import { getThreadMetaKey } from '../thread/keys.ts';
import { encodeSnapshot } from '../thread/snapshot.ts';
import type { ThreadRedis } from '../thread/types.ts';
import { type AgentThreadRef, findAgentThreads } from './find-threads.ts';
import type { ReadGate } from './read-gate.ts';

import {
  type Client,
  QueryNotRegisteredError,
  type WorkflowExecutionStatusName,
} from '@temporalio/client';
import { WorkflowNotFoundError } from '@temporalio/common';

export interface ReadAgentRunOptions {
  client: Client;
  workflowId: string;
  /**
   * A specific run; the latest run when omitted. It scopes what Temporal
   * answers — the query and thread discovery. A log rebuilt from snapshots
   * is attributed by workflow id only, so it spans every run that shared
   * the id (a continue-as-new chain, or a reused id) and wrote to the thread.
   */
  runId?: string;
  /**
   * The run's threads, when the caller recorded them. Otherwise they are
   * found in the run's history ({@link findAgentThreads}), which only works
   * within the namespace's retention.
   */
  threads?: AgentThreadRef[];
  /** The durable archive threads are flushed to when a session ends. */
  coldStore?: Pick<ColdThreadStore, 'read'>;
  /**
   * The Redis hot tier. Read first: a thread a session is still writing
   * lives here, ahead of an archive that only changes on the next flush.
   */
  hot?: ThreadRedis;
  /**
   * `auto` (default) asks the workflow first and falls back to the threads'
   * persisted log. `snapshot` skips the query — for a run whose code no
   * worker still serves, where a replay would time out or fail.
   */
  actionLogFrom?: 'auto' | 'snapshot';
}

export type AgentRunActionLogSource =
  /**
   * Answered by the workflow: this run's entries and its subagents', with
   * what it restored from earlier runs on the thread left out.
   */
  | 'query'
  /** Rebuilt from the threads' persisted state, filtered to this run. */
  | 'snapshot'
  /** Neither source had a log. */
  | 'none';

export interface AgentRunThread extends AgentThreadRef {
  /** Where the messages were read from; `missing` when neither tier had them. */
  source: 'cold' | 'hot' | 'missing';
  /** Adapter id of the stored envelopes, when the store recorded it. */
  adapter?: string;
  /**
   * The thread's stored message envelopes, parsed from JSON, in thread
   * order. A thread continued by a later run also holds that run's messages.
   */
  messages: unknown[];
}

export interface AgentRunRecord {
  workflowId: string;
  runId?: string;
  /** `UNKNOWN` when Temporal no longer has the run (past retention). */
  status: WorkflowExecutionStatusName;
  actionLog: ActionLogPage & { source: AgentRunActionLogSource };
  threads: AgentRunThread[];
}

/**
 * Everything a finished — or running — agent workflow left behind: its action
 * log and the messages of every thread it wrote to.
 *
 * The action log comes from the workflow's `getActionLog` query first.
 * Temporal answers queries on closed runs by replaying their history on a
 * worker, so this is exact for as long as the namespace retains the run and a
 * worker polls its task queue. When Temporal no longer has the run, or the
 * workflow never registered the query, it falls back to the action log the
 * sessions persisted with their threads, keeping only entries this run or its
 * subagents recorded (`dropped` then counts every eviction the threads'
 * logs saw, not only this run's). Any other failure throws.
 *
 * Messages come from the hot tier, then the cold store.
 */
export async function readAgentRun(
  options: ReadAgentRunOptions,
): Promise<AgentRunRecord> {
  const { client, workflowId, runId } = options;
  const handle = client.workflow.getHandle(workflowId, runId);

  const description = await orNotFound(() => handle.describe());
  const status = description?.status.name ?? 'UNKNOWN';

  const refs =
    options.threads ??
    (description ? await findAgentThreads(client, workflowId, runId) : []);
  const snapshots = await Promise.all(
    refs.map((ref) => readThreadSnapshot(ref, options)),
  );

  const queried =
    description && options.actionLogFrom !== 'snapshot'
      ? await orNotFound(() =>
          orQueryNotRegistered(() =>
            handle.query<ActionLogPage, [undefined]>('getActionLog', undefined),
          ),
        )
      : undefined;
  // A continued or forked thread restores the log of the runs before it, so
  // the workflow's own buffer is filtered the same way as a snapshot's.
  const actionLog = queried
    ? {
        entries: queried.entries.filter((entry) =>
          entry.agent.path.includes(workflowId),
        ),
        dropped: queried.dropped,
        source: 'query' as const,
      }
    : actionLogFromSnapshots(
        workflowId,
        snapshots.map((read) => read.snapshot),
      );

  return {
    workflowId,
    ...((runId ?? description?.runId) && {
      runId: runId ?? description?.runId,
    }),
    status,
    actionLog,
    threads: snapshots.map(({ ref, snapshot, source }) => ({
      ...ref,
      source,
      ...(snapshot?.adapter && { adapter: snapshot.adapter }),
      messages: (snapshot?.messages ?? []).map(
        (raw) => JSON.parse(raw) as unknown,
      ),
    })),
  };
}

export interface ReadThreadSnapshotOptions extends Pick<
  ReadAgentRunOptions,
  'coldStore' | 'hot'
> {
  /** Shared by every reader in the process, so their reads count against one bound. */
  snapshotGate?: ReadGate<ReadThreadSnapshotResult>;
}

export interface ReadThreadSnapshotResult {
  ref: AgentThreadRef;
  snapshot: ThreadSnapshot | null;
  source: AgentRunThread['source'];
}

export function readThreadSnapshot(
  ref: AgentThreadRef,
  { snapshotGate, ...tiers }: ReadThreadSnapshotOptions,
): Promise<ReadThreadSnapshotResult> {
  if (!snapshotGate) return readSnapshotOnce(ref, tiers);
  return snapshotGate.run(`${ref.threadKey}/${ref.threadId}`, () =>
    readSnapshotOnce(ref, tiers),
  );
}

async function readSnapshotOnce(
  ref: AgentThreadRef,
  { coldStore, hot }: ReadThreadSnapshotOptions,
): Promise<ReadThreadSnapshotResult> {
  // A flush clears the hot tier once the archive is written, so a thread
  // found hot is at least as new as its archive — newer while a session that
  // continued it is still appending.
  const warm = hot ? await readHotThreadSnapshot(hot, ref) : null;
  if (warm) return { ref, snapshot: warm, source: 'hot' };
  const cold = coldStore
    ? await coldStore.read(ref.threadKey, ref.threadId)
    : null;
  if (cold) return { ref, snapshot: cold, source: 'cold' };
  return { ref, snapshot: null, source: 'missing' };
}

/**
 * The hot snapshot, or `null` when a flush cleared it mid-read.
 * `encodeSnapshot` reads the marker, list and state one key at a time, and
 * `clearHotTier` deletes them all in one `DEL`. If the marker is still there
 * afterwards, every read landed before that delete. If it is gone, the
 * archive was written before the delete, so the caller reads that instead.
 */
export async function readHotThreadSnapshot(
  hot: ThreadRedis,
  ref: AgentThreadRef,
): Promise<ThreadSnapshot | null> {
  const snapshot = await encodeSnapshot({ redis: hot, ...ref });
  if (!snapshot) return null;
  const stillHot = await hot.exists(
    getThreadMetaKey(ref.threadKey, ref.threadId),
  );
  return stillHot > 0 ? snapshot : null;
}

/**
 * The persisted log of a thread holds every session that wrote to it, so a
 * thread continued by a later run carries that run's entries too. `path`
 * names every workflow from the root agent down, so this run's own entries
 * and its subagents' are exactly the ones whose path includes it. Entries
 * carry workflow ids, not run ids, so runs sharing an id are not told apart.
 */
function actionLogFromSnapshots(
  workflowId: string,
  snapshots: (ThreadSnapshot | null)[],
): AgentRunRecord['actionLog'] {
  const seen = new Set<string>();
  const entries: ActionLogEntry[] = [];
  let dropped = 0;
  let found = false;
  for (const snapshot of snapshots) {
    const log = snapshot?.state?.actionLog;
    if (!log) continue;
    found = true;
    dropped += log.dropped;
    for (const entry of log.entries) {
      if (!entry.agent.path.includes(workflowId) || seen.has(entry.id)) {
        continue;
      }
      seen.add(entry.id);
      entries.push(entry);
    }
  }
  return { entries, dropped, source: found ? 'snapshot' : 'none' };
}

/** `undefined` when Temporal has no such run; other throws propagate. */
async function orNotFound<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof WorkflowNotFoundError)) throw error;
    return undefined;
  }
}

/** `undefined` when the workflow never registered the query. */
async function orQueryNotRegistered<T>(
  read: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof QueryNotRegisteredError)) throw error;
    return undefined;
  }
}
