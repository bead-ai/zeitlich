import type { AgentThreadRef } from '../run-reader/find-threads.ts';
import type { RunIndexHit } from '../sidecar/types.ts';
import {
  sameExecution,
  type ThreadLineage,
  type ThreadLineageWriter,
} from '../thread/lineage.ts';
import type { RunGroupMember, RunGroupNode } from './types.ts';

export interface GroupFromLineage {
  member: RunGroupMember;
  nodes: RunGroupNode[];
  notes: string[];
}

export function nodeFromWriter(
  writer: ThreadLineageWriter,
  member: AgentThreadRef,
): RunGroupNode {
  return {
    execution: writer.execution,
    workflowType: writer.workflowType,
    agentName: writer.agentName,
    ...(writer.parent && { parent: writer.parent }),
    ...(writer.root && { root: writer.root }),
    member: { threadKey: member.threadKey, threadId: member.threadId },
    threadMode: writer.mode,
    ...(writer.status !== undefined && { status: writer.status }),
    ...(writer.exitReason !== undefined && { exitReason: writer.exitReason }),
    startedAt: writer.startedAt,
    ...(writer.endedAt !== undefined && { endedAt: writer.endedAt }),
    evidence: ['ledger'],
  };
}

export function nodeFromIndexHit(hit: RunIndexHit): RunGroupNode {
  return {
    execution: hit.execution,
    workflowType: hit.workflowType,
    agentName: hit.agentName,
    ...(hit.parent && { parent: hit.parent }),
    ...(hit.root && { root: hit.root }),
    threadMode: hit.threadMode,
    status: hit.status,
    ...(hit.exitReason !== undefined && { exitReason: hit.exitReason }),
    startedAt: hit.startedAt,
    ...(hit.endedAt !== undefined && { endedAt: hit.endedAt }),
    ...(hit.analysis && { analysis: hit.analysis }),
    evidence: ['index'],
  };
}

/**
 * A member and its nodes from the thread's ledger alone: one node per
 * execution that wrote the thread, pointing at it. A thread written before
 * ledgers has no writers and says so.
 */
export function groupFromLineage(
  ref: AgentThreadRef,
  ledger: ThreadLineage | undefined,
  options: {
    role: RunGroupMember['role'];
    threadKeyAssumed: boolean;
    snapshot?: RunGroupMember['snapshot'];
    sidecar?: RunGroupMember['sidecar'];
  },
): GroupFromLineage {
  const notes: string[] = [];
  const member: RunGroupMember = {
    threadKey: ref.threadKey,
    threadId: ref.threadId,
    role: options.role,
    threadKeyAssumed: options.threadKeyAssumed,
    writers: ledger?.writers ?? [],
    ...(ledger?.source && { source: ledger.source }),
    ...(options.snapshot && { snapshot: options.snapshot }),
    ...(options.sidecar && { sidecar: options.sidecar }),
  };
  if (!ledger) {
    notes.push(
      `thread ${ref.threadId} carries no lineage ledger (written before ledgers): its writers are not on record`,
    );
  } else if (ledger.dropped > 0) {
    notes.push(
      `thread ${ref.threadId}: ${ledger.dropped} earliest writer(s) dropped from its ledger`,
    );
  }
  const onThread = options.sidecar?.analysis;
  const nodes = (ledger?.writers ?? []).map((writer) => {
    if (!onThread || !sameExecution(onThread.execution, writer.execution)) {
      return nodeFromWriter(writer, ref);
    }
    const { execution: _execution, ...analysis } = onThread;
    return { ...nodeFromWriter(writer, ref), analysis };
  });
  return { member, nodes, notes };
}
