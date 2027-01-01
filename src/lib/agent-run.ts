import type { ThreadMode } from './lifecycle.ts';
import type { MemoryNoticeRecord } from './memory/types.ts';
import type { AgentObservabilityContext } from './observability/context.ts';
import type { CostEstimate } from './pricing.ts';
import type { SandboxSnapshot } from './sandbox/types.ts';
import type { RunAnalysis } from './sidecar/types.ts';
import type { AgentExecution } from './thread/lineage.ts';
import type {
  AgentStatus,
  SessionExitReason,
  SessionUsage,
  TokenUsage,
  UsageByModel,
} from './types.ts';
import {
  addTokenCounts,
  addUsageByModel,
  sessionTokenUsage,
  sumUsageByModel,
  toSessionUsage,
} from './usage.ts';

/** Stored as the ids of the turns' assistant messages, so they mark where a run's work sits in a shared thread. */
export interface AssistantMessageIds {
  first: string;
  last: string;
}

/** What a session reports right before `runSession` returns. */
export interface SessionExit extends AgentExecution {
  observability?: AgentObservabilityContext;
  threadId: string;
  threadKey?: string;
  /** The first and last assistant message ids this session stored. */
  assistantMessageIds?: AssistantMessageIds;
  threadMode: ThreadMode;
  /**
   * The thread this one was forked from. Present only for
   * `threadMode === "fork"`; a fork is seeded from that thread and then
   * diverges, so this records provenance, not equality.
   */
  sourceThreadId?: string;
  status: AgentStatus;
  /** Absent when a custom session does not report its exit reason. */
  exitReason?: SessionExitReason;
  /** Which adapter wrote the thread, and so how its messages decode. */
  threadAdapter?: string;
  sandboxId?: string;
  snapshot?: SandboxSnapshot;
  /** Active browser session ID, when a browser session was configured. */
  browserSessionId?: string;
  usage: SessionUsage;
  /** What the sidecar made of the session, when one ran. */
  analysis?: RunAnalysis;
  /** The sidecar's final call is the host's to make, once the run has ended. */
  analysisDeferred?: true;
  /** The memory the session loaded, whether or not its thread was told any of it. */
  memory?: { files: MemoryNoticeRecord['files'] };
}

/**
 * Everything a finished agent execution knows about itself, in the shape the
 * workflow wrappers hand to their `onRunComplete` hook.
 *
 * The thread facts are the latest session's; `assistantMessageIds` spans
 * every session on that thread, and `usage` every session the execution ran.
 *
 * No search attributes, no task queue, no database: zeitlich has no idea what
 * a caller does with these. The temporal service writes a bookkeeping row; a
 * different host could emit a metric instead.
 */
export interface AgentRunFacts
  extends Omit<
    SessionExit,
    'sandboxId' | 'snapshot' | 'browserSessionId' | 'usage'
  > {
  /**
   * `byModel` and the totals include subagents' usage; `ownByModel` is this
   * agent's alone, so it is the one to sum across runs.
   */
  usage: TokenUsage & {
    byModel: UsageByModel;
    ownByModel: UsageByModel;
    turns: number;
    /** Thread length at the last model call: the latest session's, not a sum. */
    contextTokens?: number;
    /** Summed over the execution's sessions, from those that had prices. */
    estimatedCostUsd?: number;
    unpricedModels?: string[];
  };
}

/**
 * Narrows a session-exit payload to the run facts, renaming the state
 * manager's `total*` usage keys to the {@link TokenUsage} ones both wrappers
 * already expose. Shared so the two wrappers cannot drift on the mapping.
 *
 * Pass the facts of the execution's previous session as `previous` to add its
 * usage in: the thread facts are the latest session's, the usage all of them.
 */
export function toAgentRunFacts(
  exit: SessionExit,
  previous?: AgentRunFacts,
): AgentRunFacts {
  const usage = previous
    ? toSessionUsage(
        addUsageByModel(previous.usage.byModel, exit.usage.byModel),
        addUsageByModel(previous.usage.ownByModel, exit.usage.ownByModel),
        previous.usage.turns + exit.usage.turns,
      )
    : exit.usage;
  // An earlier session on the same thread started this execution's work there.
  const earlierFirst =
    previous?.threadId === exit.threadId
      ? previous.assistantMessageIds?.first
      : undefined;
  const assistantMessageIds = exit.assistantMessageIds
    ? {
        first: earlierFirst ?? exit.assistantMessageIds.first,
        last: exit.assistantMessageIds.last,
      }
    : previous?.threadId === exit.threadId
      ? previous.assistantMessageIds
      : undefined;
  const contextTokens =
    exit.usage.contextTokens ??
    (previous?.threadId === exit.threadId
      ? previous.usage.contextTokens
      : undefined);
  const costs = [previous?.usage, exit.usage].filter(
    (u) => u?.estimatedCostUsd !== undefined,
  );
  const unpricedModels = [
    ...new Set(costs.flatMap((u) => u?.unpricedModels ?? [])),
  ];
  return {
    execution: exit.execution,
    workflowType: exit.workflowType,
    agentName: exit.agentName,
    ...(exit.parent && { parent: exit.parent }),
    ...(exit.root && { root: exit.root }),
    ...((previous?.groupRunId ?? exit.groupRunId) && {
      groupRunId: previous?.groupRunId ?? exit.groupRunId,
    }),
    ...((previous?.groupRelation ?? exit.groupRelation) && {
      groupRelation: previous?.groupRelation ?? exit.groupRelation,
    }),
    ...((previous?.observability ?? exit.observability) && {
      observability: previous?.observability ?? exit.observability,
    }),
    threadId: exit.threadId,
    ...(exit.threadKey !== undefined && { threadKey: exit.threadKey }),
    ...(assistantMessageIds && { assistantMessageIds }),
    threadMode: exit.threadMode,
    ...(exit.sourceThreadId !== undefined && {
      sourceThreadId: exit.sourceThreadId,
    }),
    ...(exit.threadAdapter !== undefined && {
      threadAdapter: exit.threadAdapter,
    }),
    status: exit.status,
    ...(exit.exitReason !== undefined && { exitReason: exit.exitReason }),
    ...(exit.analysis && { analysis: exit.analysis }),
    ...((exit.memory ?? previous?.memory) && {
      memory: exit.memory ?? previous?.memory,
    }),
    // Owed once for the execution, whichever of its sessions left it.
    ...((exit.analysisDeferred || previous?.analysisDeferred) && {
      analysisDeferred: true,
    }),
    usage: {
      ...sessionTokenUsage(usage),
      byModel: usage.byModel,
      ownByModel: usage.ownByModel,
      turns: usage.turns,
      ...(contextTokens !== undefined && { contextTokens }),
      ...(costs.length > 0 && {
        estimatedCostUsd: costs.reduce(
          (sum, u) => sum + (u?.estimatedCostUsd ?? 0),
          0,
        ),
        unpricedModels,
      }),
    },
  };
}

/**
 * A run's recorded usage with the calls of an analysis made after it added,
 * as the session adds its own sidecar's. Fields it does not know are kept.
 */
export function addAnalysisUsage<T extends Partial<AgentRunFacts['usage']>>(
  usage: T,
  byModel: UsageByModel,
  cost?: Pick<CostEstimate, 'totalUsd' | 'unpriced'>,
): T {
  return {
    ...addSubagentAnalysisUsage(usage, byModel, cost),
    ownByModel: addUsageByModel(usage.ownByModel ?? {}, byModel),
  };
}

/**
 * An ancestor's recorded usage with a subagent's later analysis added to the
 * counts that include subagents', leaving `ownByModel` as it was.
 */
export function addSubagentAnalysisUsage<
  T extends Partial<AgentRunFacts['usage']>,
>(
  usage: T,
  byModel: UsageByModel,
  cost?: Pick<CostEstimate, 'totalUsd' | 'unpriced'>,
): T {
  return {
    ...usage,
    ...addTokenCounts(usage, sumUsageByModel(byModel)),
    byModel: addUsageByModel(usage.byModel ?? {}, byModel),
    ...(cost && {
      estimatedCostUsd: (usage.estimatedCostUsd ?? 0) + cost.totalUsd,
      unpricedModels: [
        ...new Set([...(usage.unpricedModels ?? []), ...cost.unpriced]),
      ],
    }),
  };
}
