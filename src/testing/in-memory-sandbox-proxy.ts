/**
 * Workflow-safe proxy for the in-memory sandbox provider, for zeitlich's own
 * fixture workflows. A production workflow keeps its own provider's proxy; the
 * test registers the in-memory activities under that provider's id instead.
 */

import type { SandboxCreateOptions, SandboxOps } from '../lib/sandbox/types.ts';
import type { InMemoryCaps } from './in-memory-sandbox.ts';

import { proxyActivities, workflowInfo } from '@temporalio/workflow';

export function proxyInMemorySandboxOps(
  scope?: string,
  options?: Partial<Parameters<typeof proxyActivities>[0]> & {
    /** Provider id the activities were registered under. Defaults to `inMemory`. */
    providerId?: string;
  },
): SandboxOps<SandboxCreateOptions, unknown, InMemoryCaps> {
  const resolvedScope = scope ?? workflowInfo().workflowType;
  const { providerId = 'inMemory', ...activityOptions } = options ?? {};

  const acts = proxyActivities({
    startToCloseTimeout: '30s',
    retry: {
      maximumAttempts: 3,
      initialInterval: '2s',
      maximumInterval: '30s',
      backoffCoefficient: 2,
    },
    ...activityOptions,
  });

  const prefix = `${providerId}${resolvedScope.charAt(0).toUpperCase()}${resolvedScope.slice(1)}`;
  const p = (key: string): string =>
    `${prefix}${key.charAt(0).toUpperCase()}${key.slice(1)}`;

  return {
    createSandbox: acts[p('createSandbox')],
    destroySandbox: acts[p('destroySandbox')],
    pauseSandbox: acts[p('pauseSandbox')],
    resumeSandbox: acts[p('resumeSandbox')],
    snapshotSandbox: acts[p('snapshotSandbox')],
    restoreSandbox: acts[p('restoreSandbox')],
    deleteSandboxSnapshot: acts[p('deleteSandboxSnapshot')],
    forkSandbox: acts[p('forkSandbox')],
  };
}
