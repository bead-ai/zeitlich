/**
 * The agent's internal state, read through the queries every session
 * registers. A query is answered by a worker replaying the execution, so it
 * works on a closed run as long as the test's worker is still up.
 */

import type {
  ActionLogPage,
  ActionLogQueryArgs,
} from '../lib/action-log/types.ts';
import { AGENT_STATE_QUERY } from '../lib/state/handler-names.ts';
import type { AgentState, JsonSerializable } from '../lib/state/types.ts';
import type { BaseAgentState } from '../lib/types.ts';

import type { WorkflowHandle } from '@temporalio/client';

export function queryAgentState<TCustom extends JsonSerializable<TCustom>>(
  handle: WorkflowHandle,
): Promise<AgentState<TCustom>> {
  return handle.query<AgentState<TCustom>, []>(AGENT_STATE_QUERY);
}

export function queryActionLog(
  handle: WorkflowHandle,
  args?: ActionLogQueryArgs,
): Promise<ActionLogPage> {
  return handle.query<ActionLogPage, [ActionLogQueryArgs | undefined]>(
    'getActionLog',
    args,
  );
}

const TIMED_OUT: unique symbol = Symbol('timed out');

function withDeadline<T>(
  promise: Promise<T>,
  remainingMs: number,
): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), Math.max(remainingMs, 0));
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export interface WaitForAgentStateOptions {
  /** Defaults to 20 seconds. */
  timeoutMs?: number;
  /** Defaults to 50 milliseconds. */
  intervalMs?: number;
}

/**
 * Polls `getAgentState` until `predicate` holds. Rejects naming the last
 * state seen, so a stuck run is diagnosable from the failure alone.
 */
export async function waitForAgentState<
  TCustom extends JsonSerializable<TCustom>,
>(
  handle: WorkflowHandle,
  predicate: (state: AgentState<TCustom>) => boolean,
  options: WaitForAgentStateOptions = {},
): Promise<AgentState<TCustom>> {
  const { timeoutMs = 20_000, intervalMs = 50 } = options;
  const deadline = Date.now() + timeoutMs;
  let last: AgentState<TCustom> | undefined;
  while (Date.now() < deadline) {
    // A query with no worker to answer it would otherwise wait past the
    // promised timeout.
    const next = await withDeadline(
      queryAgentState<TCustom>(handle),
      deadline - Date.now(),
    );
    if (next === TIMED_OUT) break;
    last = next;
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  // `AgentState<TCustom>` keeps the base fields, but TypeScript cannot see
  // through the generic `Omit` to say so.
  const base = last as BaseAgentState | undefined;
  const seen = base
    ? `status ${base.status}, turn ${base.turns}, version ${base.version}`
    : 'no state read';
  throw new Error(
    `waitForAgentState: predicate not met within ${timeoutMs}ms for ${handle.workflowId} (last: ${seen})`,
  );
}
