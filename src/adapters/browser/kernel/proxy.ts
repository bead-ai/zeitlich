import { proxyBrowserOps } from '../proxy.ts';
import type { KernelBrowserCreateOptions } from './types.ts';

import type { proxyActivities } from '@temporalio/workflow';

export function proxyKernelBrowserOps(
  scope?: string,
  options?: Partial<Parameters<typeof proxyActivities>[0]>,
) {
  return proxyBrowserOps<KernelBrowserCreateOptions>(
    'kernelBrowser',
    scope,
    options,
  );
}
