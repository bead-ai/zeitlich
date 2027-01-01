import type { StepProxyOptions } from '../../../runtime/workflow.ts';
import { proxyBrowserOps } from '../proxy.ts';
import type { AgentCoreBrowserCreateOptions } from './types.ts';

export function proxyAgentCoreBrowserOps(
  scope?: string,
  options?: Partial<StepProxyOptions>,
) {
  return proxyBrowserOps<AgentCoreBrowserCreateOptions>(
    'agentcoreBrowser',
    scope,
    options,
  );
}
