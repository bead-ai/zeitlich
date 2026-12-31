import { describe, expect, it, vi } from 'vitest';

// Each proxied activity resolves to its own name, so the tests can assert on
// exactly which Temporal activity the proxy would invoke.
vi.mock('@temporalio/workflow', () => ({
  proxyActivities: () =>
    new Proxy(
      {},
      {
        get: (_target, key: string) => async () => key,
      },
    ),
  workflowInfo: () => ({ workflowType: 'webAgent' }),
}));

import { BrowserSessionManager } from '../../../lib/browser/manager.ts';
import type {
  BrowserSessionCreateResult,
  BrowserSessionProvider,
} from '../../../lib/browser/types.ts';
import { proxyKernelBrowserOps } from './proxy.ts';
import type { KernelBrowserCreateOptions } from './types.ts';

describe('proxyKernelBrowserOps', () => {
  it('prefixes activity names with the adapter id and the explicit scope', async () => {
    const ops = proxyKernelBrowserOps('webAgent');

    await expect(ops.createBrowser()).resolves.toBe(
      'kernelBrowserWebAgentCreateBrowser',
    );
    await expect(ops.destroyBrowser('session-1')).resolves.toBe(
      'kernelBrowserWebAgentDestroyBrowser',
    );
    await expect(ops.isBrowserAlive('session-1')).resolves.toBe(
      'kernelBrowserWebAgentIsBrowserAlive',
    );
  });

  it('defaults the scope to the workflow type', async () => {
    const ops = proxyKernelBrowserOps();

    await expect(ops.createBrowser()).resolves.toBe(
      'kernelBrowserWebAgentCreateBrowser',
    );
  });

  it('resolves the same names a manager registers for a Kernel provider', () => {
    const provider: BrowserSessionProvider<KernelBrowserCreateOptions> = {
      id: 'kernelBrowser',
      supportedCapabilities: new Set<never>(),
      create: async (): Promise<BrowserSessionCreateResult> => {
        throw new Error('not implemented');
      },
      get: async () => {
        throw new Error('not implemented');
      },
      destroy: async () => undefined,
    };

    const activities = new BrowserSessionManager(provider).createActivities(
      'webAgent',
    );

    expect(Object.keys(activities).sort()).toEqual([
      'kernelBrowserWebAgentCreateBrowser',
      'kernelBrowserWebAgentDestroyBrowser',
      'kernelBrowserWebAgentIsBrowserAlive',
    ]);
  });
});
