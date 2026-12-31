import { proxyBrowserOps } from '../proxy.ts';
import type { AgentCoreBrowserCreateOptions } from './types.ts';

import type { proxyActivities } from '@temporalio/workflow';

export function proxyAgentCoreBrowserOps(
  scope?: string,
  options?: Partial<Parameters<typeof proxyActivities>[0]>,
) {
  return proxyBrowserOps<AgentCoreBrowserCreateOptions>(
    'agentcoreBrowser',
    scope,
    options,
  );
}
