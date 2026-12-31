import { virtualFsActivityName } from './activity-names.ts';
import type { FileEntryMetadata, VirtualFsOps } from './types.ts';

import { proxyActivities, workflowInfo } from '@temporalio/workflow';

/**
 * The session's `virtualFs.ops`, calling the activities
 * `createVirtualFsActivities` (or `bindVirtualFs(...).activities`) registers
 * under the same scope. The scope defaults to the workflow type.
 *
 * @example
 * ```typescript
 * import { proxyVirtualFsOps } from 'zeitlich/workflow';
 *
 * createSession({
 *   virtualFs: { ops: proxyVirtualFsOps<MyCtx, MyMeta>('View'), ctx },
 * });
 * ```
 */
export function proxyVirtualFsOps<TCtx = unknown, TMeta = FileEntryMetadata>(
  scope?: string,
  options?: Partial<Parameters<typeof proxyActivities>[0]>,
): VirtualFsOps<TCtx, TMeta> {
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
    resolveFileTree:
      activities[virtualFsActivityName(resolvedScope, 'resolveFileTree')],
  };
}
