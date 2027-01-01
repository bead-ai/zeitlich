/**
 * Workflow-safe proxy for Daytona sandbox operations.
 *
 * Uses longer timeouts than in-memory providers since Daytona
 * sandboxes are remote and creation involves provisioning.
 *
 * Import this from `zeitlich/adapters/sandbox/daytona/workflow`
 * in your Temporal workflow files.
 *
 * By default the scope is derived from `workflowInfo().workflowType`,
 * so activities are automatically namespaced per workflow.
 *
 * Daytona only exposes base sandbox lifecycle (`create`/`destroy`) — the
 * returned proxy is typed with `TCaps = never`, so calling
 * `pauseSandbox` / `snapshotSandbox` / `forkSandbox` / etc. on it is a
 * TypeScript error rather than a runtime throw.
 *
 * @example
 * ```typescript
 * import { proxyDaytonaSandboxOps } from 'zeitlich/adapters/sandbox/daytona/workflow';
 *
 * const sandbox = proxyDaytonaSandboxOps();
 * ```
 */
import { proxyActivities, workflowInfo } from '@temporalio/workflow';
import type { SandboxOps } from '../../../lib/sandbox/types.ts';
import type { DaytonaSandboxCreateOptions } from './types.ts';

const ADAPTER_PREFIX = 'daytona';

export function proxyDaytonaSandboxOps(
  scope?: string,
  options?: Parameters<typeof proxyActivities>[0],
): SandboxOps<DaytonaSandboxCreateOptions, unknown, never> {
  const resolvedScope = scope ?? workflowInfo().workflowType;

  // biome-ignore lint/suspicious/noExplicitAny: each activity has its own signature
  const acts = proxyActivities<Record<string, (...args: any[]) => any>>(
    options ?? {
      startToCloseTimeout: '120s',
      retry: {
        maximumAttempts: 3,
        initialInterval: '5s',
        maximumInterval: '60s',
        backoffCoefficient: 3,
      },
    },
  );

  const prefix = `${ADAPTER_PREFIX}${resolvedScope.charAt(0).toUpperCase()}${resolvedScope.slice(1)}`;
  const p = (key: string): string =>
    `${prefix}${key.charAt(0).toUpperCase()}${key.slice(1)}`;

  return {
    createSandbox: acts[p('createSandbox')],
    destroySandbox: acts[p('destroySandbox')],
  } as SandboxOps<DaytonaSandboxCreateOptions, unknown, never>;
}
