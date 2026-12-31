import { memoryActivityName } from './activity-names.ts';
import type { MemoryOps } from './types.ts';

import { proxyActivities, workflowInfo } from '@temporalio/workflow';

/**
 * The session's `memory.ops`, calling the activity `createMemoryActivities`
 * registers under the same scope. The scope defaults to the workflow type.
 *
 * @example
 * ```typescript
 * import { proxyMemoryOps } from 'zeitlich/workflow';
 *
 * createSession({ memory: { ops: proxyMemoryOps<MyCtx>('Researcher'), ctx } });
 * ```
 */
export function proxyMemoryOps<TCtx = unknown>(
  scope?: string,
  options?: Partial<Parameters<typeof proxyActivities>[0]>,
): MemoryOps<TCtx> {
  const resolvedScope = scope ?? workflowInfo().workflowType;

  const activities = proxyActivities({
    startToCloseTimeout: '30s',
    retry: {
      maximumAttempts: 3,
      initialInterval: '2s',
      maximumInterval: '30s',
      backoffCoefficient: 2,
    },
    ...options,
  });

  return {
    loadMemory: activities[memoryActivityName(resolvedScope, 'loadMemory')],
  };
}
