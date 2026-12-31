import {
  type AgentThreadRef,
  findAgentThreads,
} from '../run-reader/find-threads.ts';
import {
  type ReadThreadSnapshotResult,
  readThreadSnapshot,
} from '../run-reader/read-agent-run.ts';
import { createMemoryLruCache } from '../run-timeline/cache.ts';
import { summariseRunAnalysis } from '../sidecar/summary.ts';
import type { RunIndex } from '../sidecar/types.ts';
import {
  type ExecutionHandle,
  sameExecution,
  type ThreadLineage,
  type ThreadLineageWriter,
} from '../thread/lineage.ts';
import { groupFromLineage, nodeFromIndexHit } from './group.ts';
import type {
  RunGroup,
  RunGroupCache,
  RunGroupLocated,
  RunGroupLocator,
  RunGroupLocatorDeps,
  RunGroupMember,
  RunGroupNode,
  RunGroupQuery,
} from './types.ts';
import {
  listChildExecutions,
  listExecutions,
  quoteVisibilityValue,
} from './visibility.ts';

import type { Client } from '@temporalio/client';
import { WorkflowNotFoundError } from '@temporalio/common';

const DEFAULT_THREAD_KEY = 'messages';
const DEFAULT_MAX_NODES = 500;
/** Parents climbed from a subagent's thread to its root. */
const MAX_CLIMB = 8;
const DEFAULT_GROUP_CACHE_ENTRIES = 32;
const DEFAULT_GROUP_CACHE_MAX_AGE_MS = 30_000;
/** Temporal, index and thread reads in flight at once while the tree is walked. */
const READ_CONCURRENCY = 8;
/** Executions past the one being applied whose reads may already be started. */
const READ_AHEAD = 8;

/** The group a thread's writers recorded, when any did. */
const groupRunIdOf = (thread: ThreadRead): string | undefined =>
  thread.ledger?.writers.find((writer) => writer.groupRunId)?.groupRunId;

const threadKeyOf = (ref: AgentThreadRef): string =>
  `${ref.threadKey}\u0000${ref.threadId}`;
const executionKeyOf = (execution: ExecutionHandle): string =>
  `${execution.workflowId}\u0000${execution.runId}`;

const isCancellation = (error: unknown): boolean =>
  error instanceof Error && error.name === 'AbortError';

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Never rejects, so a read started ahead of need cannot go unhandled. */
const settle = <T>(promise: Promise<T>): Promise<Settled<T>> =>
  promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );

const unwrapSettled = <T>(settled: Settled<T>): T => {
  if (!settled.ok) throw settled.error;
  return settled.value;
};

class WalkEnded extends Error {
  override name = 'WalkEnded';
}

/**
 * Runs at most `concurrency` tasks at once; a task must not wait on another.
 * Once closed, a task still waiting for its turn is dropped unrun.
 */
function createLimiter(concurrency: number) {
  let running = 0;
  let closed = false;
  const waiting: (() => void)[] = [];
  const run = async <T>(task: () => Promise<T>): Promise<T> => {
    // A finished task hands its slot straight to the next one waiting, so a
    // new caller cannot slip in between and run one over the limit.
    if (running >= concurrency) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      running++;
    }
    try {
      if (closed) throw new WalkEnded();
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
  return {
    run,
    close: () => {
      closed = true;
    },
  };
}

/** A group cache in process memory; an entry older than `maxAgeMs` is a miss, since a live group changes. */
export function createMemoryRunGroupCache({
  maxEntries = DEFAULT_GROUP_CACHE_ENTRIES,
  maxAgeMs = DEFAULT_GROUP_CACHE_MAX_AGE_MS,
  now = () => Date.now(),
}: {
  maxEntries?: number;
  maxAgeMs?: number;
  now?: () => number;
} = {}): RunGroupCache & { clear(): void } {
  const store = createMemoryLruCache<{ group: RunGroup; at: number }>({
    maxEntries,
  });
  return {
    async get(key) {
      const entry = await store.get(key);
      if (!entry || now() - entry.at > maxAgeMs) return null;
      return entry.group;
    },
    async set(key, group) {
      await store.set(key, { group, at: now() });
    },
    clear() {
      store.clear();
    },
  };
}

/** What the walk keeps of a thread: never the snapshot, which holds every message. */
interface ThreadRead {
  ref: AgentThreadRef;
  source: ReadThreadSnapshotResult['source'];
  ledger: ThreadLineage | undefined;
  snapshot: NonNullable<RunGroupMember['snapshot']>;
  sidecar: RunGroupMember['sidecar'] | undefined;
}

/** An execution's threads, with the notes the lookup left, kept to be applied in walk order. */
interface ThreadsOfExecution {
  refs: AgentThreadRef[];
  via?: 'index' | 'history';
  notes: string[];
}

/** One execution's children, read before the walk reaches it. */
interface NodeReads {
  listed?: Promise<Settled<Awaited<ReturnType<typeof listChildExecutions>>>>;
  /** By child execution; absent for a child a ledger had already placed. */
  childThreads: Map<string, Promise<Settled<ThreadsOfExecution>>>;
  indexed?: Promise<
    Settled<{
      hits: Awaited<ReturnType<RunIndex['search']>> | undefined;
      notes: string[];
    }>
  >;
}

/**
 * Finds the group a thread or an execution belongs to. The ledgers say who
 * wrote each thread and where a fork came from; Temporal says which
 * executions a run started and which threads those wrote. Without a client
 * the group is what the ledgers and the index can tell, and `coverage` says
 * what was not looked at.
 */
export function createRunGroupLocator(
  deps: RunGroupLocatorDeps,
): RunGroupLocator {
  const defaultThreadKey = deps.defaultThreadKey ?? DEFAULT_THREAD_KEY;
  const maxNodes = deps.maxNodes ?? DEFAULT_MAX_NODES;
  const tiers = {
    ...(deps.coldStore && { coldStore: deps.coldStore }),
    ...(deps.hot && { hot: deps.hot }),
    ...(deps.snapshotGate && { snapshotGate: deps.snapshotGate }),
  };

  const snapshotInfo = (
    read: ReadThreadSnapshotResult,
  ): NonNullable<RunGroupMember['snapshot']> => ({
    source: read.source,
    ...(read.snapshot?.adapter && { adapter: read.snapshot.adapter }),
    messages: read.snapshot?.messages.length ?? 0,
  });

  const sidecarInfo = (
    read: ReadThreadSnapshotResult,
  ): RunGroupMember['sidecar'] | undefined => {
    const record = read.snapshot?.state?.sidecar;
    if (!record) return undefined;
    const { analysis } = record;
    return {
      entries: record.entries.length,
      ...(analysis && {
        analysis: {
          execution: analysis.execution,
          ...summariseRunAnalysis(analysis),
        },
      }),
    };
  };

  const readThread = async (ref: AgentThreadRef): Promise<ThreadRead> => {
    const read = await readThreadSnapshot(ref, tiers);
    return {
      ref,
      source: read.source,
      ledger: read.snapshot?.state?.lineage ?? undefined,
      snapshot: snapshotInfo(read),
      sidecar: sidecarInfo(read),
    };
  };

  const fromLineage = (
    thread: ThreadRead,
    role: RunGroupMember['role'],
    threadKeyAssumed: boolean,
  ) =>
    groupFromLineage(thread.ref, thread.ledger, {
      role,
      threadKeyAssumed,
      snapshot: thread.snapshot,
      ...(thread.sidecar && { sidecar: thread.sidecar }),
    });

  /** The threads an execution wrote, by the index first, then by its history. */
  const threadsOf = async (
    execution: ExecutionHandle | { workflowId: string },
    notes: string[],
  ): Promise<{ refs: AgentThreadRef[]; via?: 'index' | 'history' }> => {
    const indexed = await threadsFromIndex(deps.index, execution, notes);
    if (indexed.length > 0) return { refs: indexed, via: 'index' };
    if (!deps.client) return { refs: [] };
    try {
      const refs = await findAgentThreads(
        deps.client,
        execution.workflowId,
        'runId' in execution ? execution.runId : undefined,
      );
      return { refs, via: 'history' };
    } catch (error) {
      if (isCancellation(error)) throw error;
      notes.push(
        `history of ${execution.workflowId} not read: ${messageOf(error)}`,
      );
      return { refs: [] };
    }
  };

  /** The thread of an execution: the one whose ledger names it, else the first it wrote. */
  const threadOfExecution = async (
    execution: ExecutionHandle | { workflowId: string },
    notes: string[],
  ): Promise<ThreadRead | undefined> => {
    const { refs } = await threadsOf(execution, notes);
    let first: ThreadRead | undefined;
    for (const ref of refs) {
      const thread = await readThread(ref);
      if (thread.source === 'missing') continue;
      first ??= thread;
      if (
        thread.ledger?.writers.some((writer) =>
          'runId' in execution
            ? sameExecution(writer.execution, execution)
            : writer.execution.workflowId === execution.workflowId,
        )
      ) {
        return thread;
      }
    }
    if (first) {
      notes.push(
        `no ledger names ${execution.workflowId}; its first thread stands in`,
      );
    }
    return first;
  };

  /**
   * The opener of a thread opened by a child execution leads to its parent's
   * thread. A fork by an execution with no parent is a conversation of its
   * own, so the climb stops there.
   */
  const climbToRoot = async (
    start: ThreadRead,
    notes: string[],
  ): Promise<ThreadRead> => {
    let current = start;
    for (let hops = 0; hops < MAX_CLIMB; hops++) {
      const opener = current.ledger?.writers[0];
      const parent = opener?.parent;
      if (!parent) return current;
      const above = await threadOfExecution(parent, notes);
      if (!above) {
        notes.push(
          `thread ${current.ref.threadId} was opened by a child of ${parent.workflowId}, whose thread could not be found; grouped from here`,
        );
        return current;
      }
      if (threadKeyOf(above.ref) === threadKeyOf(current.ref)) return current;
      current = above;
    }
    notes.push(`stopped climbing after ${MAX_CLIMB} parents`);
    return current;
  };

  const groupQuery = (groupRunId: string): string | undefined =>
    deps.groupSearchAttribute
      ? `${deps.groupSearchAttribute} = ${quoteVisibilityValue(groupRunId)}`
      : undefined;

  /**
   * The thread of the execution that opened the group, looked up by its run
   * id, by the index first, then by visibility.
   */
  const groupRootThread = async (
    groupRunId: string,
    notes: string[],
  ): Promise<ThreadRead | undefined> => {
    if (deps.index) {
      const [opener] =
        (await searchIndex(
          deps.index,
          { groupRunId, runId: groupRunId, limit: 1 },
          notes,
        )) ?? [];
      if (opener) {
        const thread = await readThread(opener.thread);
        if (thread.source !== 'missing') return thread;
      }
    }
    if (deps.client) {
      try {
        const listed = await listExecutions(
          deps.client,
          { query: `RunId = ${quoteVisibilityValue(groupRunId)}` },
          1,
          1,
        );
        const [opener] = listed.executions;
        if (opener) return threadOfExecution(opener.execution, notes);
      } catch (error) {
        if (isCancellation(error)) throw error;
        notes.push(`group ${groupRunId} not listed: ${messageOf(error)}`);
      }
    }
    notes.push(
      `the execution that opened group ${groupRunId} could not be found; grouped from the threads' parents`,
    );
    return undefined;
  };

  const expandTree = async (
    group: RunGroup,
    reads: Map<string, ThreadRead>,
  ): Promise<void> => {
    const { notes } = group.coverage;
    const members = new Map(group.members.map((m) => [threadKeyOf(m), m]));
    const nodes = new Map(
      group.nodes.map((n) => [executionKeyOf(n.execution), n]),
    );
    const queue = [...group.nodes];
    let cut = false;
    const noteCut = (): void => {
      if (cut) return;
      cut = true;
      notes.push(`tree cut at ${maxNodes} executions`);
    };
    // The reads of the next few executions are started ahead, under one
    // limit, and applied one execution at a time in walk order, so the group,
    // its budget and its notes come out as a one-at-a-time walk would leave
    // them. Reads still waiting when the walk ends are dropped.
    const limiter = createLimiter(READ_CONCURRENCY);
    const limit = limiter.run;
    // The children whose threads a level may read ahead, shared by its
    // executions: past the budget left the walk would not use what it read.
    let readAheadLeft = 0;
    const pendingReads = new Map<string, Promise<Settled<ThreadRead>>>();
    const readOnce = (ref: AgentThreadRef): Promise<Settled<ThreadRead>> => {
      const key = threadKeyOf(ref);
      const done = reads.get(key);
      if (done) return Promise.resolve({ ok: true, value: done });
      let pending = pendingReads.get(key);
      if (!pending) {
        pending = settle(limit(() => readThread(ref)));
        pendingReads.set(key, pending);
      }
      return pending;
    };
    const readThreadsOf = (
      execution: ExecutionHandle,
    ): Promise<Settled<ThreadsOfExecution>> =>
      settle(
        limit(async () => {
          const lookupNotes: string[] = [];
          const found = await threadsOf(execution, lookupNotes);
          return { ...found, notes: lookupNotes };
        }).then((found) => {
          const [ref] = found.refs;
          if (ref && !members.has(threadKeyOf(ref))) void readOnce(ref);
          return found;
        }),
      );
    const startReads = (node: RunGroupNode): NodeReads => {
      const childThreads = new Map<
        string,
        Promise<Settled<ThreadsOfExecution>>
      >();
      const { client, index } = deps;
      const listed =
        client &&
        settle(
          limit(() =>
            // Children already known from a ledger take no budget, so the
            // listing is bounded by the whole budget plus one, which tells a
            // cut from a fit; `addNode` spends the budget that is left.
            listChildExecutions(client, node.execution, maxNodes + 1),
          ).then((children) => {
            for (const child of children.executions) {
              if (readAheadLeft <= 0) break;
              const key = executionKeyOf(child.execution);
              if (nodes.get(key)?.member) continue;
              readAheadLeft--;
              childThreads.set(key, readThreadsOf(child.execution));
            }
            return children;
          }),
        );
      const indexed =
        index &&
        settle(
          limit(async () => {
            const searchNotes: string[] = [];
            const hits = await searchIndex(
              index,
              { parent: node.execution, limit: maxNodes + 1 },
              searchNotes,
            );
            for (const hit of hits ?? []) {
              if (readAheadLeft <= 0) break;
              if (members.has(threadKeyOf(hit.thread))) continue;
              readAheadLeft--;
              void readOnce(hit.thread);
            }
            return { hits, notes: searchNotes };
          }),
        );
      return {
        childThreads,
        ...(listed && { listed }),
        ...(indexed && { indexed }),
      };
    };
    /** `undefined` once the budget is spent: the node is not recorded. */
    const addNode = (node: RunGroupNode): RunGroupNode | undefined => {
      const key = executionKeyOf(node.execution);
      const existing = nodes.get(key);
      if (existing) {
        // What is already known stays; a second sighting only fills gaps.
        for (const evidence of node.evidence) {
          if (!existing.evidence.includes(evidence)) {
            existing.evidence.push(evidence);
          }
        }
        for (const [field, value] of Object.entries(node)) {
          if (field === 'evidence' || value === undefined) continue;
          if (existing[field as keyof RunGroupNode] === undefined) {
            Object.assign(existing, { [field]: value });
          }
        }
        return existing;
      }
      if (group.nodes.length >= maxNodes) {
        noteCut();
        return undefined;
      }
      nodes.set(key, node);
      group.nodes.push(node);
      queue.push(node);
      return node;
    };
    const attachThread = async (
      node: RunGroupNode,
      ref: AgentThreadRef,
      threadKeyAssumed: boolean,
      role: RunGroupMember['role'] = 'subagent',
    ): Promise<void> => {
      const known = members.get(threadKeyOf(ref));
      if (known) {
        node.member = { threadKey: ref.threadKey, threadId: ref.threadId };
        return;
      }
      const thread = unwrapSettled(await readOnce(ref));
      reads.set(threadKeyOf(ref), thread);
      const built = fromLineage(thread, role, threadKeyAssumed);
      notes.push(...built.notes);
      members.set(threadKeyOf(ref), built.member);
      group.members.push(built.member);
      node.member = { threadKey: ref.threadKey, threadId: ref.threadId };
      for (const writerNode of built.nodes) {
        if (!addNode(writerNode)) break;
      }
    };

    /** False when the listing failed, so the index may stand in. */
    const expandFromVisibility = async (
      node: RunGroupNode,
      started: NodeReads,
    ): Promise<boolean> => {
      if (!started.listed) return false;
      const listed = await started.listed;
      if (!listed.ok) {
        if (isCancellation(listed.error)) throw listed.error;
        notes.push(
          `children of ${node.execution.workflowId} not listed: ${messageOf(listed.error)}`,
        );
        return false;
      }
      const children = listed.value;
      if (children.truncated) {
        notes.push(
          `children of ${node.execution.workflowId} cut at ${children.executions.length}`,
        );
        group.coverage.unresolvedExecutions.push(node.execution);
      }
      for (const child of children.executions) {
        const childNode = addNode({
          execution: child.execution,
          workflowType: child.type,
          parent: node.execution,
          executionStatus: child.executionStatus,
          ...(child.agentStatus && { status: child.agentStatus }),
          startedAt: child.startTime,
          ...(child.closeTime && { endedAt: child.closeTime }),
          evidence: ['visibility'],
        });
        if (!childNode) {
          group.coverage.unresolvedExecutions.push(node.execution);
          break;
        }
        if (childNode.member) continue;
        const { refs, via, ...found } = unwrapSettled(
          await (started.childThreads.get(executionKeyOf(child.execution)) ??
            readThreadsOf(child.execution)),
        );
        notes.push(...found.notes);
        if (via && !childNode.evidence.includes(via)) {
          childNode.evidence.push(via);
        }
        const [ref] = refs;
        if (ref) await attachThread(childNode, ref, false);
      }
      return true;
    };

    /** False when the search failed. */
    const expandFromIndex = async (
      node: RunGroupNode,
      started: NodeReads,
    ): Promise<boolean> => {
      if (!started.indexed) return false;
      const { hits, notes: searchNotes } = unwrapSettled(await started.indexed);
      notes.push(...searchNotes);
      if (!hits) return false;
      for (const hit of hits) {
        const childNode = addNode(nodeFromIndexHit(hit));
        if (!childNode) {
          group.coverage.unresolvedExecutions.push(node.execution);
          break;
        }
        if (!childNode.member) await attachThread(childNode, hit.thread, false);
      }
      return true;
    };

    // Once a continued thread holds a later run's analysis, an earlier run's
    // is only in the index.
    if (deps.index) {
      const hits = await searchIndex(
        deps.index,
        { threadId: group.root.threadId, limit: maxNodes },
        notes,
      );
      const { threadKey, threadId } = group.root;
      for (const hit of hits ?? []) {
        if (threadKeyOf(hit.thread) !== threadKeyOf(group.root)) continue;
        const member = { threadKey, threadId };
        if (!addNode({ ...nodeFromIndexHit(hit), member })) break;
      }
    }

    /**
     * Every execution that recorded the group, so a top-level fork of one of
     * its threads joins it; the walk then goes through what each started.
     */
    const sweepGroup = async (groupRunId: string): Promise<void> => {
      if (deps.index) {
        const hits = await searchIndex(
          deps.index,
          { groupRunId, limit: maxNodes + 1 },
          notes,
        );
        if (hits && hits.length > maxNodes) {
          notes.push(`group ${groupRunId} cut at ${maxNodes} recorded runs`);
        }
        for (const hit of (hits ?? []).slice(0, maxNodes)) {
          const node = addNode(nodeFromIndexHit(hit));
          if (!node) return;
          if (!node.member) {
            await attachThread(
              node,
              hit.thread,
              false,
              hit.parent ? 'subagent' : 'fork',
            );
          }
        }
      }
      const query = groupQuery(groupRunId);
      if (!deps.client || !query) return;
      let listed: Awaited<ReturnType<typeof listExecutions>>;
      try {
        listed = await listExecutions(
          deps.client,
          { query },
          maxNodes + 1,
          maxNodes + 1,
        );
      } catch (error) {
        if (isCancellation(error)) throw error;
        notes.push(`group ${groupRunId} not listed: ${messageOf(error)}`);
        return;
      }
      if (listed.truncated) {
        notes.push(`group ${groupRunId} listing cut at ${maxNodes + 1}`);
      }
      for (const summary of listed.executions) {
        const node = addNode({
          execution: summary.execution,
          workflowType: summary.type,
          ...(summary.parent && { parent: summary.parent }),
          executionStatus: summary.executionStatus,
          ...(summary.agentStatus && { status: summary.agentStatus }),
          startedAt: summary.startTime,
          ...(summary.closeTime && { endedAt: summary.closeTime }),
          evidence: ['visibility'],
        });
        if (!node) return;
        if (node.member) continue;
        const { refs, via, ...found } = unwrapSettled(
          await readThreadsOf(summary.execution),
        );
        notes.push(...found.notes);
        if (via && !node.evidence.includes(via)) node.evidence.push(via);
        const [ref] = refs;
        if (ref) {
          await attachThread(
            node,
            ref,
            false,
            summary.parent ? 'subagent' : 'fork',
          );
        }
      }
    };

    try {
      if (group.groupRunId) await sweepGroup(group.groupRunId);
      walk: while (queue.length > 0) {
        const level = queue.splice(0);
        readAheadLeft = maxNodes - group.nodes.length;
        const started: NodeReads[] = [];
        for (const [position, node] of level.entries()) {
          if (group.nodes.length >= maxNodes) {
            // Nothing more could be added, so the rest of the queue is not walked.
            const pending = [...level.slice(position), ...queue.splice(0)].map(
              (rest) => rest.execution,
            );
            notes.push(
              `node budget of ${maxNodes} spent; children of ${pending.length} execution(s) not looked for`,
            );
            group.coverage.unresolvedExecutions.push(...pending);
            break walk;
          }
          while (
            started.length < Math.min(level.length, position + 1 + READ_AHEAD)
          ) {
            started.push(startReads(level[started.length]));
          }
          const nodeReads = started[position];
          // Visibility lists running children and forgets each finished one at
          // its own retention; the index remembers the finished ones. Either can
          // miss what the other holds, so both are read and merged.
          const listed = await expandFromVisibility(node, nodeReads);
          const indexed = await expandFromIndex(node, nodeReads);
          const forgotten = group.coverage.temporal === 'past_retention';
          if (!indexed && (!listed || forgotten)) {
            group.coverage.unresolvedExecutions.push(node.execution);
          }
        }
      }
    } finally {
      limiter.close();
    }
    if (!deps.client && !deps.index && group.nodes.length > 0) {
      notes.push(
        'no Temporal client and no run index: subagent executions were not looked for',
      );
    }
  };

  const describeRoot = async (
    client: Client,
    group: RunGroup,
  ): Promise<void> => {
    const opener = group.nodes[0];
    if (!opener) return;
    try {
      await client.workflow
        .getHandle(opener.execution.workflowId, opener.execution.runId)
        .describe();
      group.coverage.temporal = 'used';
    } catch (error) {
      if (isCancellation(error)) throw error;
      if (error instanceof WorkflowNotFoundError) {
        group.coverage.temporal = 'past_retention';
        return;
      }
      group.coverage.notes.push(
        `root execution not described: ${messageOf(error)}`,
      );
    }
  };

  return {
    async locate(query: RunGroupQuery): Promise<RunGroupLocated> {
      const notes: string[] = [];
      let start: ThreadRead | undefined;
      let threadKeyAssumed = false;
      if (query.threadId) {
        const ref = {
          threadKey: query.threadKey ?? defaultThreadKey,
          threadId: query.threadId,
        };
        threadKeyAssumed = query.threadKey === undefined;
        start = await readThread(ref);
        if (start.source === 'missing') {
          return {
            found: false,
            reason: 'thread_missing',
            detail: `thread ${ref.threadId} (key ${ref.threadKey}) is in neither the hot tier nor the archive`,
          };
        }
      } else if (query.groupRunId) {
        start = await groupRootThread(query.groupRunId, notes);
        if (!start) {
          const detail = `the execution that opened group ${query.groupRunId} could not be found`;
          return deps.client || deps.index
            ? { found: false, reason: 'execution_unknown', detail }
            : {
                found: false,
                reason: 'needs_temporal',
                detail: `${detail}: finding it needs a Temporal client or a run index`,
              };
        }
      } else if (query.execution) {
        start = await threadOfExecution(query.execution, notes);
        if (!start) {
          const detail = `no thread of ${query.execution.workflowId} could be found`;
          return deps.client || deps.index
            ? { found: false, reason: 'execution_unknown', detail }
            : {
                found: false,
                reason: 'needs_temporal',
                detail: `${detail}: finding an execution's thread needs a Temporal client or a run index`,
              };
        }
      } else {
        return {
          found: false,
          reason: 'execution_unknown',
          detail: 'name a thread, an execution or a group',
        };
      }

      const startGroup = groupRunIdOf(start);
      const opensGroup = start.ledger?.writers.some(
        (writer) => writer.execution.runId === startGroup,
      );
      const root =
        startGroup && !opensGroup
          ? ((await groupRootThread(startGroup, notes)) ??
            (await climbToRoot(start, notes)))
          : startGroup
            ? start
            : await climbToRoot(start, notes);
      const groupRunId = groupRunIdOf(root) ?? startGroup;
      const cacheKey = `group/${root.ref.threadKey}/${root.ref.threadId}`;
      const cached = await deps.cache?.get(cacheKey);
      if (cached) return { found: true, group: cached };

      const reads = new Map<string, ThreadRead>([
        [threadKeyOf(root.ref), root],
      ]);
      const built = fromLineage(
        root,
        'root',
        root === start && threadKeyAssumed,
      );
      const group: RunGroup = {
        v: 1,
        root: root.ref,
        ...(groupRunId && { groupRunId }),
        members: [built.member],
        nodes: built.nodes,
        ...(root.ledger?.source && { forkedFrom: root.ledger.source }),
        coverage: {
          temporal: deps.client ? 'used' : 'unavailable',
          unresolvedExecutions: [],
          notes: [...notes, ...built.notes],
        },
        discoveredAt: new Date().toISOString(),
      };
      if (deps.client) await describeRoot(deps.client, group);
      await expandTree(group, reads);
      await deps.cache?.set(cacheKey, group);
      return { found: true, group };
    },
  };
}

/** `undefined` when the search failed; the note says why. */
async function searchIndex(
  index: RunIndex,
  query: Parameters<RunIndex['search']>[0],
  notes: string[],
): Promise<Awaited<ReturnType<RunIndex['search']>> | undefined> {
  try {
    return await index.search(query);
  } catch (error) {
    if (isCancellation(error)) throw error;
    notes.push(`run index not searched: ${messageOf(error)}`);
    return undefined;
  }
}

async function threadsFromIndex(
  index: RunIndex | undefined,
  execution: ExecutionHandle | { workflowId: string },
  notes: string[],
): Promise<AgentThreadRef[]> {
  if (!index) return [];
  const hits = await searchIndex(index, { execution, limit: 1 }, notes);
  const thread = hits?.[0]?.thread;
  return thread
    ? [{ threadKey: thread.threadKey, threadId: thread.threadId }]
    : [];
}

/** The range of a member's own turns, for a thread that holds a copied prefix. */
export function memberAssistantMessageIds(
  writers: readonly ThreadLineageWriter[],
): { first: string; last: string } | undefined {
  const ids = writers
    .map((writer) => writer.assistantMessageIds)
    .filter((range): range is { first: string; last: string } => !!range);
  const first = ids[0];
  const last = ids[ids.length - 1];
  return first && last ? { first: first.first, last: last.last } : undefined;
}
