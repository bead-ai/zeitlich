export const AGENT_STATE_QUERY = 'getAgentState';
export const AGENT_PROGRESS_QUERY = 'getAgentProgress';

export const MODEL_REQUEST_STATE_QUERY = 'getModelRequestState';

export const VIRTUAL_FS_STATE_QUERY = 'getVirtualFsState';

/** Keyed by the agent's name, not its workflow type. */
export function agentMessageUpdateName(agentName: string): string {
  return `add${agentName}Message`;
}
