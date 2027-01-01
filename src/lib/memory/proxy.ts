import {
  runInfo,
  type StepProxyOptions,
  steps,
} from '../../runtime/workflow.ts';
import { memoryActivityName } from './activity-names.ts';
import type { MemoryOps } from './types.ts';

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
  options?: Partial<StepProxyOptions>,
): MemoryOps<TCtx> {
  const resolvedScope = scope ?? runInfo().workflowType;

  const activities = steps({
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
