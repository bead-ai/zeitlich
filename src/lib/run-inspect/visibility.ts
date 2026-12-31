import { AGENT_STATUS_SEARCH_ATTRIBUTE } from '../agent-status.ts';
import type { ExecutionHandle } from '../thread/lineage.ts';
import type { AgentStatus } from '../types.ts';

import type {
  Client,
  WorkflowExecutionDescription,
  WorkflowExecutionInfo,
  WorkflowExecutionStatusName,
} from '@temporalio/client';

export interface ExecutionSummary {
  execution: ExecutionHandle;
  type: string;
  executionStatus: WorkflowExecutionStatusName;
  agentStatus?: AgentStatus;
  /** ISO 8601. */
  startTime: string;
  closeTime?: string;
  parent?: ExecutionHandle;
  root?: ExecutionHandle;
}

export interface ExecutionFilters {
  /** A raw visibility query; the other filters are added to it. */
  query?: string;
  workflowType?: string;
  workflowId?: string;
  parent?: ExecutionHandle;
  agentStatus?: AgentStatus;
  executionStatus?: WorkflowExecutionStatusName;
  /** ISO 8601. */
  startedAfter?: string;
  startedBefore?: string;
}

export const DEFAULT_LIST_LIMIT = 50;
export const MAX_LIST_LIMIT = 100;

/** Visibility status names differ from the status names the client decodes. */
const EXECUTION_STATUS_VALUES: Record<WorkflowExecutionStatusName, string> = {
  UNSPECIFIED: 'Unspecified',
  RUNNING: 'Running',
  COMPLETED: 'Completed',
  FAILED: 'Failed',
  CANCELLED: 'Canceled',
  TERMINATED: 'Terminated',
  CONTINUED_AS_NEW: 'ContinuedAsNew',
  TIMED_OUT: 'TimedOut',
  PAUSED: 'Paused',
  UNKNOWN: 'Unknown',
};

/** A double-quoted visibility literal with the quote and the backslash escaped. */
export function quoteVisibilityValue(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function buildVisibilityQuery(filters: ExecutionFilters): string {
  const clauses: string[] = [];
  if (filters.query?.trim()) clauses.push(`(${filters.query.trim()})`);
  if (filters.workflowType) {
    clauses.push(
      `WorkflowType = ${quoteVisibilityValue(filters.workflowType)}`,
    );
  }
  if (filters.workflowId) {
    clauses.push(`WorkflowId = ${quoteVisibilityValue(filters.workflowId)}`);
  }
  if (filters.parent) {
    clauses.push(
      `ParentWorkflowId = ${quoteVisibilityValue(filters.parent.workflowId)}`,
      `ParentRunId = ${quoteVisibilityValue(filters.parent.runId)}`,
    );
  }
  if (filters.agentStatus) {
    clauses.push(
      `${AGENT_STATUS_SEARCH_ATTRIBUTE} = ${quoteVisibilityValue(filters.agentStatus)}`,
    );
  }
  if (filters.executionStatus) {
    clauses.push(
      `ExecutionStatus = ${quoteVisibilityValue(EXECUTION_STATUS_VALUES[filters.executionStatus])}`,
    );
  }
  if (filters.startedAfter) {
    clauses.push(
      `StartTime >= ${quoteVisibilityValue(new Date(filters.startedAfter).toISOString())}`,
    );
  }
  if (filters.startedBefore) {
    clauses.push(
      `StartTime <= ${quoteVisibilityValue(new Date(filters.startedBefore).toISOString())}`,
    );
  }
  return clauses.join(' AND ');
}

function handleOf(
  execution:
    | WorkflowExecutionInfo['parentExecution']
    | WorkflowExecutionInfo['rootExecution'],
): ExecutionHandle | undefined {
  const workflowId = execution?.workflowId;
  const runId = execution?.runId;
  return workflowId && runId ? { workflowId, runId } : undefined;
}

export function summarizeExecution(
  info: WorkflowExecutionInfo | WorkflowExecutionDescription,
): ExecutionSummary {
  const agentStatus = info.searchAttributes[AGENT_STATUS_SEARCH_ATTRIBUTE];
  const parent = handleOf(info.parentExecution);
  const root = handleOf(info.rootExecution);
  return {
    execution: { workflowId: info.workflowId, runId: info.runId },
    type: info.type,
    executionStatus: info.status.name,
    ...(Array.isArray(agentStatus) &&
      typeof agentStatus[0] === 'string' && {
        agentStatus: agentStatus[0] as AgentStatus,
      }),
    startTime: info.startTime.toISOString(),
    ...(info.closeTime && { closeTime: info.closeTime.toISOString() }),
    ...(parent && { parent }),
    ...(root && { root }),
  };
}

export interface ExecutionList {
  query: string;
  executions: ExecutionSummary[];
  /** More matched than the limit allowed. */
  truncated: boolean;
}

export async function listExecutions(
  client: Client,
  filters: ExecutionFilters,
  limit = DEFAULT_LIST_LIMIT,
  /** For a caller with a budget of its own; the tool stays at {@link MAX_LIST_LIMIT}. */
  hardLimit = MAX_LIST_LIMIT,
): Promise<ExecutionList> {
  const query = buildVisibilityQuery(filters);
  const executions: ExecutionSummary[] = [];
  const max = Math.min(Math.max(1, limit), hardLimit);
  let truncated = false;
  for await (const info of client.workflow.list(query ? { query } : {})) {
    if (executions.length >= max) {
      truncated = true;
      break;
    }
    executions.push(summarizeExecution(info));
  }
  return { query, executions, truncated };
}

/** The direct children of one execution, as Temporal's own "Children" tab lists them, up to `limit`. */
export function listChildExecutions(
  client: Client,
  parent: ExecutionHandle,
  limit = MAX_LIST_LIMIT,
): Promise<ExecutionList> {
  return listExecutions(client, { parent }, limit, Math.max(1, limit));
}
