import type { StepProxyOptions } from '../../../runtime/workflow.ts';
import { proxyBrowserOps } from '../proxy.ts';
import type { KernelBrowserCreateOptions } from './types.ts';

export function proxyKernelBrowserOps(
  scope?: string,
  options?: Partial<StepProxyOptions>,
) {
  return proxyBrowserOps<KernelBrowserCreateOptions>(
    'kernelBrowser',
    scope,
    options,
  );
}
