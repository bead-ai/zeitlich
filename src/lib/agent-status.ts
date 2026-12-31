import type { AgentStatus } from './types.ts';

import { upsertSearchAttributes } from '@temporalio/workflow';

/**
 * Custom Temporal search attribute carrying the agent's terminal status.
 * Written from inside the workflow via `upsertSearchAttributes` — Temporal
 * does not inherit it from a parent, so an execution that never calls
 * {@link emitAgentStatusSearchAttribute} has no value, ever, and is invisible
 * to `agentStatus = "FAILED"` style visibility queries.
 *
 * Read paths derive sample/run status from a single `workflow.list` call
 * instead of `describe()` + `result()` per workflow, so the attribute must be
 * set before the workflow returns.
 *
 * Must be registered as a `Keyword` on every Temporal namespace this code
 * runs against:
 *   `temporal operator search-attribute create --name agentStatus --type Keyword`
 */
export const AGENT_STATUS_SEARCH_ATTRIBUTE = 'agentStatus' as const;

/** `defineWorkflow` and `defineSubagentWorkflow` call this on every exit path. */
export function emitAgentStatusSearchAttribute(status: AgentStatus): void {
  upsertSearchAttributes({ [AGENT_STATUS_SEARCH_ATTRIBUTE]: [status] });
}

/** Returning with RUNNING or no session status means the workflow stopped short. */
export function resolveTerminalAgentStatus(
  status: AgentStatus | undefined,
): AgentStatus {
  return status === undefined || status === 'RUNNING' ? 'FAILED' : status;
}
