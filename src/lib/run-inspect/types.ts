import type { ThreadMode } from '../lifecycle.ts';
import type { TextModel } from '../model/text-model.ts';
import type { RunMapCaps } from '../run-map/types.ts';
import type { AgentThreadRef } from '../run-reader/find-threads.ts';
import type { ReadThreadSnapshotResult } from '../run-reader/read-agent-run.ts';
import type { ReadGate } from '../run-reader/read-gate.ts';
import type { RunTimeline } from '../run-timeline/types.ts';
import type { SidecarRecord } from '../sidecar/record.ts';
import type { RunAnalysisSummary, RunIndex } from '../sidecar/types.ts';
import type { ColdThreadStore } from '../thread/cold-store.ts';
import type {
  AgentExecution,
  ExecutionHandle,
  ThreadLineageSource,
  ThreadLineageWriter,
} from '../thread/lineage.ts';
import type { RequestPrefixes } from '../thread/request-prefix.ts';
import type { ThreadRedis } from '../thread/types.ts';
import type { AgentStatus, SessionExitReason } from '../types.ts';

import type { Client, WorkflowExecutionStatusName } from '@temporalio/client';

/** One thread of a group: one timeline, whichever executions wrote it. */
export interface RunGroupMember extends AgentThreadRef {
  /** `fork`: a thread forked by an execution of the group that has no parent. */
  role: 'root' | 'subagent' | 'fork';
  /** The key was not read from a record but taken from the root or the default. */
  threadKeyAssumed: boolean;
  /** From the thread's ledger; empty for a thread written before ledgers. */
  writers: ThreadLineageWriter[];
  /** Set on a thread that began as a copy of another. */
  source?: ThreadLineageSource;
  snapshot?: {
    source: 'hot' | 'cold' | 'missing';
    adapter?: string;
    messages: number;
  };
  /** What the sidecar left on the thread, when a session ran one. */
  sidecar?: {
    entries: number;
    analysis?: RunAnalysisSummary & { execution: ExecutionHandle };
  };
}

export type RunGroupEvidence = 'ledger' | 'visibility' | 'history' | 'index';

/** One execution of the group's tree, with whatever of it was seen. */
export interface RunGroupNode extends Partial<AgentExecution> {
  execution: ExecutionHandle;
  /** The thread it wrote, when known. */
  member?: AgentThreadRef;
  threadMode?: ThreadMode;
  status?: AgentStatus;
  exitReason?: SessionExitReason;
  executionStatus?: WorkflowExecutionStatusName;
  startedAt?: string;
  endedAt?: string;
  /** Set when the sidecar analysed this execution, from its thread or the run index. */
  analysis?: RunAnalysisSummary;
  evidence: RunGroupEvidence[];
}

export interface RunGroupCoverage {
  temporal: 'used' | 'unavailable' | 'past_retention';
  /** Executions whose children could not be looked for. */
  unresolvedExecutions: ExecutionHandle[];
  notes: string[];
}

/**
 * A root thread, every execution that wrote it, and the subagent executions
 * those spawned with their threads. Where executions recorded their group,
 * also every top-level fork of its threads and what those spawned. Its
 * identity is the root thread.
 */
export interface RunGroup {
  v: 1;
  root: AgentThreadRef;
  /** The group its executions recorded, when they did. */
  groupRunId?: string;
  members: RunGroupMember[];
  nodes: RunGroupNode[];
  /** Set when the root thread is itself a fork of another thread. */
  forkedFrom?: ThreadLineageSource;
  coverage: RunGroupCoverage;
  /** ISO 8601. */
  discoveredAt: string;
}

export interface RunGroupQuery {
  /** The group's id: the run id of the execution that opened it. */
  groupRunId?: string;
  threadId?: string;
  /** Defaults to the locator's default key. */
  threadKey?: string;
  /** An execution to find the thread of; a workflow id alone means its latest run. */
  execution?: ExecutionHandle | { workflowId: string };
}

export type RunGroupLocated =
  | { found: true; group: RunGroup }
  | {
      found: false;
      reason: 'thread_missing' | 'execution_unknown' | 'needs_temporal';
      detail: string;
    };

export interface RunGroupCache {
  get(key: string): Promise<RunGroup | null>;
  set(key: string, group: RunGroup): Promise<void>;
}

export interface RunGroupLocatorDeps {
  coldStore?: Pick<ColdThreadStore, 'read'>;
  hot?: ThreadRedis;
  /** For the subagent tree and for finding an execution's thread; the ledgers stand in without it. */
  client?: Client;
  index?: RunIndex;
  /** The Keyword search attribute sessions set to their group; see `groupSearchAttribute` on a session. */
  groupSearchAttribute?: string;
  /** Defaults to `messages`. */
  defaultThreadKey?: string;
  cache?: RunGroupCache;
  /** Shared by every reader in the process, so their reads count against one bound. */
  snapshotGate?: ReadGate<ReadThreadSnapshotResult>;
  /** Nodes the tree walk stops at. Defaults to 500. */
  maxNodes?: number;
}

export interface RunGroupLocator {
  locate(query: RunGroupQuery): Promise<RunGroupLocated>;
}

export interface MemberTimeline {
  member: RunGroupMember;
  /** Uncapped, with the model's thinking. */
  timeline: RunTimeline;
  /** From the thread's persisted state, as it stands at the read. */
  sidecar?: SidecarRecord;
  /** The system prompts and tools the thread's writers sent, by fingerprint. */
  requestPrefixes?: RequestPrefixes;
}

export interface MemberTimelineReader {
  read(member: RunGroupMember): Promise<MemberTimeline>;
}

export interface RunInspectDeps {
  locator: RunGroupLocator;
  timelines: MemberTimelineReader;
  /** For `find_runs`; the group tools work without it. */
  client?: Client;
  /** For the recorded analyses; summaries and maps are recomputed without it. */
  index?: RunIndex;
  /** For summaries and questions on demand. */
  textModel?: TextModel;
  mapCaps?: Partial<RunMapCaps>;
}
