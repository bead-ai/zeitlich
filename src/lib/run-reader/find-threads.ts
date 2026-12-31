import type { Client } from '@temporalio/client';
import { decodeArrayFromPayloads } from '@temporalio/common/internal/internal-non-workflow';

/** Where a thread lives: the `threadKey` namespace and the thread's id. */
export interface AgentThreadRef {
  threadKey: string;
  threadId: string;
}

/** The thread key `createThreadManager` falls back to when none is passed. */
const DEFAULT_THREAD_KEY = 'messages';

/**
 * Every session calls `loadThreadState(threadId, threadKey)` once its thread
 * exists, whatever its mode, so these activities name each thread the run
 * wrote to. Activity types are `<adapter><Scope>LoadThreadState`
 * (`createThreadOpsProxy`).
 */
const LOAD_THREAD_STATE_SUFFIX = 'LoadThreadState';

/**
 * The threads a workflow run wrote to, read from its event history: the
 * arguments of its `loadThreadState` activities, in the order the sessions
 * opened them, without duplicates.
 *
 * History lives only as long as the namespace's retention, so this finds
 * nothing for a run that has aged out — the caller then needs the thread id
 * from wherever it recorded it (the `session.start` action-log entry carries
 * it, as does any record the host wrote from `onSessionExit`). Subagents run
 * as child workflows with their own history: read each child by its id.
 */
export async function findAgentThreads(
  client: Client,
  workflowId: string,
  runId?: string,
): Promise<AgentThreadRef[]> {
  const history = await client.workflow
    .getHandle(workflowId, runId)
    .fetchHistory();
  const found = new Map<string, AgentThreadRef>();
  for (const event of history.events ?? []) {
    const scheduled = event.activityTaskScheduledEventAttributes;
    const activityType = scheduled?.activityType?.name;
    if (!activityType?.endsWith(LOAD_THREAD_STATE_SUFFIX)) continue;
    const [threadId, threadKey] = await decodeArrayFromPayloads(
      client.options.loadedDataConverter,
      scheduled?.input?.payloads,
    );
    if (typeof threadId !== 'string') continue;
    const ref = {
      threadId,
      threadKey: typeof threadKey === 'string' ? threadKey : DEFAULT_THREAD_KEY,
    };
    found.set(`${ref.threadKey}\u0000${ref.threadId}`, ref);
  }
  return [...found.values()];
}
